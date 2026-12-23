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
          role="button"
          tabindex="0"
          @click="handleClick(task)"
          @keydown="onRowKeydown($event, task)"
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
        ref="sideMenuRef"
        class="side-task-context-menu"
        role="menu"
        aria-label="边路任务操作菜单"
        :style="sideMenuStyle"
        @click.stop
        @contextmenu.prevent
      >
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="menuShare">
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 2.25v7.25" />
            <path d="M5.25 4.75 8 2l2.75 2.75" />
            <path d="M3.25 8.5v3.75a1.5 1.5 0 0 0 1.5 1.5h6.5a1.5 1.5 0 0 0 1.5-1.5V8.5" />
          </svg>
          <span class="context-menu-label">分享…</span>
        </div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="menuExportJsonl">
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 2.25v7.5" />
            <path d="M5.25 7.25 8 10l2.75-2.75" />
            <path d="M3 11.25v1.25a1.25 1.25 0 0 0 1.25 1.25h7.5A1.25 1.25 0 0 0 13 12.5v-1.25" />
          </svg>
          <span class="context-menu-label">导出 JSONL</span>
        </div>
        <div class="context-menu-divider" role="separator"></div>
        <div
          class="context-menu-item"
          :class="{ disabled: !selectedTask || !canPromote(selectedTask) }"
          role="menuitem"
          :aria-disabled="!selectedTask || !canPromote(selectedTask) ? 'true' : undefined"
          tabindex="-1"
          @click="menuPromote"
        >
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4.5 11.5 11.5 4.5" />
            <path d="M6.25 4.5H11.5v5.25" />
          </svg>
          <span class="context-menu-label">升级为主会话</span>
        </div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="menuEditTitle">
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M11.35 2.4a1.45 1.45 0 0 1 2.05 2.05L5.7 12.15 2.75 13l.85-2.95 7.75-7.65Z" />
            <path d="M9.9 3.85 11.95 5.9" />
          </svg>
          <span class="context-menu-label">编辑标题</span>
        </div>
        <div class="context-menu-divider" role="separator"></div>
        <div class="context-menu-item danger" role="menuitem" tabindex="-1" @click="menuDelete">
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M2.75 4.5h10.5" />
            <path d="M6 4.5V3.4a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.1" />
            <path d="M4.25 4.5l.6 8.1a1.25 1.25 0 0 0 1.25 1.15h3.8a1.25 1.25 0 0 0 1.25-1.15l.6-8.1" />
            <path d="M6.75 7.25v3.75M9.25 7.25v3.75" />
          </svg>
          <span class="context-menu-label">删除</span>
        </div>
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
import { computeContextMenuPosition, type ContextMenuPosition } from '../../utils/contextMenuPosition'
import {
  DEFAULT_SIDE_TASK_PREVIEW,
  isDifferentSideTaskDataset,
  sliceVisibleSideTasks,
} from '../../utils/sideTaskList'

const props = defineProps<{
  tasks?: SideTaskItem[]
  listMode?: 'standard' | 'focus' | 'folded' | 'favorite'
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

const sideMenuRef = ref<HTMLDivElement | null>(null)
const sideMenuPos = ref<ContextMenuPosition>({ x: 0, y: 0, originX: 'left', originY: 'top' })

const contextMenu = reactive({
  visible: false,
  x: 0,
  y: 0,
  taskId: null as number | null,
})

const sideMenuStyle = computed(() => ({
  left: `${sideMenuPos.value.x}px`,
  top: `${sideMenuPos.value.y}px`,
  transformOrigin: `${sideMenuPos.value.originY} ${sideMenuPos.value.originX}`,
}))

watch(
  () => [contextMenu.visible, contextMenu.x, contextMenu.y] as const,
  async ([visible, anchorX, anchorY]) => {
    if (!visible) return
    sideMenuPos.value = computeContextMenuPosition(
      anchorX,
      anchorY,
      0,
      0,
      window.innerWidth,
      window.innerHeight,
    )
    await nextTick()
    const el = sideMenuRef.value
    if (!el) return
    const rect = el.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) return
    sideMenuPos.value = computeContextMenuPosition(
      anchorX,
      anchorY,
      rect.width,
      rect.height,
      window.innerWidth,
      window.innerHeight,
    )
  },
)

const shareVisible = ref(false)
const shareSessionId = ref('')

const selectedTask = computed(() =>
  sortedTasks.value.find(task => task.id === contextMenu.taskId) ?? null,
)

function phaseClass(phase: TaskPhase) {
  switch (phase) {
    case 'RUNNING':
    case 'RESUMING':
      return 'running mao-breath'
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

/** 行键盘可达：Enter / Space 等价单击（行内输入框 / 操作按钮自带语义，不在此重复处理）。 */
function onRowKeydown(e: KeyboardEvent, task: SideTaskItem) {
  if (e.target instanceof HTMLElement && e.target.closest('input, button')) return
  if (e.key !== 'Enter' && e.key !== ' ') return
  e.preventDefault()
  handleClick(task)
}

function openContextMenu(e: { clientX: number; clientY: number }, task: SideTaskItem) {
  if (editingId.value === task.id || confirmingDeleteId.value === task.id) return
  contextMenu.taskId = task.id
  contextMenu.x = e.clientX
  contextMenu.y = e.clientY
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

/** 点击菜单外关闭右键菜单。首击只关菜单不穿透（原生菜单语义）：capture 吞掉该 click，
 *  避免先冒泡触发菜单下方行（如误进其他会话）再关菜单。挂 document capture，
 *  与 TaskIndexPanel 等同节点监听器互不拦截（stopPropagation 不影响同节点其余监听）。 */
function onGlobalClick(e: MouseEvent) {
  if (!contextMenu.visible) return
  const target = e.target instanceof Element ? e.target : null
  if (target && target.closest('.task-context-menu')) return
  e.preventDefault()
  e.stopPropagation()
  closeContextMenu()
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
  document.addEventListener('click', onGlobalClick, true)
  window.addEventListener('resize', onViewportChange)
  window.addEventListener('scroll', onViewportChange, true)
  void nextTick(updateOverflowHint)
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => updateOverflowHint())
    if (listEl.value) resizeObserver.observe(listEl.value)
  }
})

onUnmounted(() => {
  document.removeEventListener('click', onGlobalClick, true)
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
  font-size: var(--panel-text-sub);
  color: var(--panel-muted);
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
  border-radius: var(--panel-item-radius);
  cursor: pointer;
  transition: background-color var(--aw-motion-fast) ease;
}

.side-task-item:hover {
  background: var(--panel-hover);
}

.side-task-item:focus-visible {
  outline: none;
  box-shadow: inset 0 0 0 2px var(--aw-primary-ring);
}

/* 选中态与左栏任务行同口径：--panel-selected 淡主色底 + 主色标题，不加粗不描边 */
.side-task-item.active {
  background: var(--panel-selected);
}

.side-task-item.active .side-task-title {
  color: var(--panel-primary);
}

/* 编辑 / 待确认删除：与 hover 同档的淡底。原先亮色用 --aw-surface-pearl、暗色另写一条
   rgba(255,255,255,0.06) 覆写，后者正是 --panel-hover 的暗色值，收口后一条规则覆盖两档。 */
.side-task-item.editing,
.side-task-item.confirming-delete {
  background: var(--panel-hover);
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
  background: var(--panel-muted-light);
}

.side-task-phase-dot.running {
  background: var(--panel-primary);
}

.side-task-phase-dot.waiting { background: var(--panel-amber); }
.side-task-phase-dot.completed { background: var(--panel-green); }
.side-task-phase-dot.failed { background: var(--panel-red); }
.side-task-phase-dot.idle { background: var(--panel-muted-light); }

.side-task-title {
  flex: 1;
  min-width: 0;
  font-size: var(--panel-text-title);
  /* 与左栏任务行同字重（500）：选中不再单独加粗，避免整列跳档 */
  font-weight: 500;
  line-height: 1.38;
  color: var(--panel-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  letter-spacing: var(--aw-tracking);
}

.side-task-title-input {
  flex: 1;
  min-width: 0;
  font-size: var(--panel-text-title);
  font-weight: 500;
  line-height: 1.38;
  color: var(--panel-ink);
  letter-spacing: var(--aw-tracking);
  background: var(--panel-hover);
  border: 1px solid var(--panel-primary);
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
  font-size: var(--panel-text-sub);
  line-height: 1.25;
  color: var(--panel-muted);
}

.side-task-item-meta.danger {
  color: var(--panel-red);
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
  background: var(--panel-bg);
  border-radius: var(--aw-radius-xs);
  cursor: pointer;
  transition: background-color var(--aw-motion-fast) ease, color var(--aw-motion-fast) ease;
  color: var(--panel-muted);
}

.action-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.action-confirm {
  background: var(--panel-red-soft);
  color: var(--panel-red);
}

.action-confirm:hover {
  background: color-mix(in srgb, var(--panel-red) 20%, transparent);
}

.action-confirm-edit {
  background: var(--panel-primary-soft);
  color: var(--panel-primary);
}

.action-confirm-edit:hover {
  background: color-mix(in srgb, var(--panel-primary) 16%, transparent);
}

.action-cancel:hover {
  background: var(--panel-hover);
  color: var(--panel-ink);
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
  border-radius: var(--panel-item-radius);
  background: transparent;
  color: var(--panel-muted);
  font-family: inherit;
  font-size: var(--panel-text-sub);
  line-height: 1.3;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--aw-motion-fast) ease, color var(--aw-motion-fast) ease;
}

.side-task-toggle-btn:hover {
  background: var(--panel-hover);
  color: var(--panel-ink);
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
    font-size: 12px;
  }

  .side-task-item-meta {
    padding-left: 12px;
    font-size: 10.5px;
  }
}
</style>

<style>
.side-task-context-menu {
  position: fixed;
  z-index: 9999;
  min-width: 164px;
  max-width: 228px;
  padding: 5px;
  background: rgba(252, 252, 254, 0.88);
  backdrop-filter: saturate(190%) blur(24px);
  -webkit-backdrop-filter: saturate(190%) blur(24px);
  border: 1px solid rgba(0, 0, 0, 0.08);
  border-radius: 10px;
  box-shadow:
    0 12px 32px -4px rgba(0, 0, 0, 0.14),
    0 3px 10px -2px rgba(0, 0, 0, 0.06),
    inset 0 0.5px 0 rgba(255, 255, 255, 0.85);
  font-family: var(--aw-font-text);
  user-select: none;
  -webkit-app-region: no-drag;
  animation: side-task-context-menu-in 110ms cubic-bezier(0.2, 0, 0, 1);
}

@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
  .side-task-context-menu {
    background: var(--aw-surface, #ffffff);
  }
}

@keyframes side-task-context-menu-in {
  from {
    opacity: 0;
    transform: scale(0.96);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .side-task-context-menu {
    animation: none;
  }
}

.side-task-context-menu .context-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 28px;
  padding: 0 9px;
  border-radius: 6px;
  color: var(--aw-ink, #1d1d1f);
  font-size: 13px;
  font-weight: 450;
  line-height: 1;
  letter-spacing: 0.01em;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 80ms ease, color 80ms ease;
}

.side-task-context-menu .context-menu-icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.4;
  stroke-linecap: round;
  stroke-linejoin: round;
  color: rgba(29, 29, 31, 0.58);
  transition: color 80ms ease, opacity 80ms ease;
}

.side-task-context-menu .context-menu-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.side-task-context-menu .context-menu-item:hover {
  background: var(--aw-primary, #0066cc);
  color: #ffffff;
}

.side-task-context-menu .context-menu-item:hover .context-menu-icon {
  color: #ffffff;
  opacity: 1;
}

.side-task-context-menu .context-menu-item:active {
  filter: brightness(0.92);
}

.side-task-context-menu .context-menu-divider {
  height: 1px;
  margin: 4px 8px;
  background: rgba(0, 0, 0, 0.08);
}

.side-task-context-menu .context-menu-item.danger {
  color: #d92d20;
}

.side-task-context-menu .context-menu-item.danger .context-menu-icon {
  color: #d92d20;
  opacity: 0.86;
}

.side-task-context-menu .context-menu-item.danger:hover {
  background: #e53935;
  color: #ffffff;
}

.side-task-context-menu .context-menu-item.danger:hover .context-menu-icon {
  color: #ffffff;
  opacity: 1;
}

.side-task-context-menu .context-menu-item.disabled {
  opacity: 0.38;
  cursor: default;
}

.side-task-context-menu .context-menu-item.disabled:hover,
.side-task-context-menu .context-menu-item.disabled:active {
  background: transparent;
  color: var(--aw-ink, #1d1d1f);
  filter: none;
}

.side-task-context-menu .context-menu-item.disabled:hover .context-menu-icon {
  color: rgba(29, 29, 31, 0.58);
}

[data-theme="dark"] .side-task-context-menu {
  background: rgba(38, 38, 42, 0.88);
  border-color: rgba(255, 255, 255, 0.12);
  box-shadow:
    0 14px 36px -4px rgba(0, 0, 0, 0.56),
    0 4px 12px -2px rgba(0, 0, 0, 0.36),
    inset 0 0.5px 0 rgba(255, 255, 255, 0.09);
}

@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
  [data-theme="dark"] .side-task-context-menu {
    background: #26262a;
  }
}

[data-theme="dark"] .side-task-context-menu .context-menu-item {
  color: rgba(245, 245, 247, 0.92);
}

[data-theme="dark"] .side-task-context-menu .context-menu-icon {
  color: rgba(235, 235, 245, 0.56);
}

[data-theme="dark"] .side-task-context-menu .context-menu-item:hover {
  background: var(--aw-primary, #0066cc);
  color: #ffffff;
}

[data-theme="dark"] .side-task-context-menu .context-menu-item:hover .context-menu-icon {
  color: #ffffff;
}

[data-theme="dark"] .side-task-context-menu .context-menu-divider {
  background: rgba(255, 255, 255, 0.10);
}

[data-theme="dark"] .side-task-context-menu .context-menu-item.danger {
  color: #ff6961;
}

[data-theme="dark"] .side-task-context-menu .context-menu-item.danger .context-menu-icon {
  color: #ff6961;
  opacity: 0.88;
}

[data-theme="dark"] .side-task-context-menu .context-menu-item.danger:hover {
  background: #e53935;
  color: #ffffff;
}

[data-theme="dark"] .side-task-context-menu .context-menu-item.danger:hover .context-menu-icon {
  color: #ffffff;
}

[data-theme="dark"] .side-task-context-menu .context-menu-item.disabled:hover {
  background: transparent;
  color: rgba(245, 245, 247, 0.92);
}

[data-theme="dark"] .side-task-context-menu .context-menu-item.disabled:hover .context-menu-icon {
  color: rgba(235, 235, 245, 0.56);
}
</style>
