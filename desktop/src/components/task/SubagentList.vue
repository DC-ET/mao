<template>
  <div class="subagent-panel">
    <div v-if="!tasks || tasks.length === 0" class="subagent-empty">
      暂无子代理
    </div>
    <template v-else>
      <div
        v-if="roleFilters.length > 0"
        ref="filterBarEl"
        class="subagent-filters"
        :class="{ 'has-more-right': hasMoreFiltersRight }"
        role="group"
        aria-label="按类型筛选子代理"
        @scroll.passive="updateFilterOverflow"
      >
        <button
          v-for="filter in roleFilters"
          :key="filter.key"
          type="button"
          class="subagent-filter-tab"
          :class="{ active: selectedRole === filter.key }"
          :aria-pressed="selectedRole === filter.key"
          @click="selectRole(filter.key)"
        >
          <span class="filter-label">{{ filter.label }}</span>
          <span class="filter-count">{{ filter.count }}</span>
        </button>
      </div>

      <div
        ref="listEl"
        class="subagent-list"
        :class="{
          'is-expanded': expanded && sliceResult.canToggle,
          'has-more-above': hasMoreAbove,
          'has-more-below': hasMoreBelow,
        }"
        @scroll.passive="updateOverflowHint"
      >
        <button
          v-for="task in sliceResult.visible"
          :key="task.id"
          type="button"
          class="subagent-item"
          :class="{ active: activeId != null && task.id === activeId }"
          :aria-current="activeId != null && task.id === activeId ? 'true' : undefined"
          :title="formatSubagentTooltip(task)"
          @click="emit('open-subagent', { childSessionId: task.id, title: task.title || '子代理' })"
        >
          <span class="subagent-item-main">
            <span class="subagent-phase-dot" :class="phaseClass(task.phase)" aria-hidden="true"></span>
            <span class="subagent-title">{{ task.title || '子代理' }}</span>
          </span>
          <span
            v-if="(task.agentType && selectedRole === 'ALL') || task.createdAt"
            class="subagent-item-meta"
          >
            <span v-if="task.agentType && selectedRole === 'ALL'" class="subagent-type">{{ task.agentType }}</span>
            <span v-if="task.agentType && selectedRole === 'ALL' && task.createdAt" class="subagent-meta-sep" aria-hidden="true">·</span>
            <span v-if="task.createdAt" class="subagent-elapsed">{{ formatRelativeTime(task.createdAt) }}</span>
          </span>
        </button>
      </div>

      <button
        v-if="sliceResult.canToggle"
        type="button"
        class="subagent-toggle-btn"
        :aria-expanded="expanded"
        @click="toggleExpand"
      >
        <span>{{ expanded ? '收起' : `其余 ${sliceResult.hiddenCount} 项` }}</span>
        <svg
          class="subagent-toggle-chevron"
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
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { SubagentItem, TaskPhase } from '../../stores/session'
import { useRelativeTime, formatRelativeTime } from '../../composables/useRelativeTime'
import {
  DEFAULT_SUBAGENT_PREVIEW,
  buildSubagentRoleFilters,
  filterSubagentsByRole,
  formatSubagentTooltip,
  isDifferentSubagentDataset,
  sliceVisibleSubagents,
  sortSubagents,
} from '../../utils/subagentList'

const props = defineProps<{
  tasks?: SubagentItem[]
  /** 当前中心区正在查看的子代理会话 ID，用于列表激活高亮 */
  activeId?: number | null
}>()

useRelativeTime()

const emit = defineEmits<{
  'open-subagent': [payload: { childSessionId: number; title: string }]
}>()

const filterBarEl = ref<HTMLElement | null>(null)
const listEl = ref<HTMLElement | null>(null)
const selectedRole = ref<string>('ALL')
const expanded = ref(false)
const hasMoreAbove = ref(false)
const hasMoreBelow = ref(false)
const hasMoreFiltersRight = ref(false)

const sortedTasks = computed(() => sortSubagents(props.tasks ?? []))
const roleFilters = computed(() => buildSubagentRoleFilters(sortedTasks.value, DEFAULT_SUBAGENT_PREVIEW))
const filteredTasks = computed(() => filterSubagentsByRole(sortedTasks.value, selectedRole.value))
const sliceResult = computed(() =>
  sliceVisibleSubagents(filteredTasks.value, expanded.value, DEFAULT_SUBAGENT_PREVIEW),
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
    case 'CANCELLED':
      return 'cancelled'
    default:
      return 'idle'
  }
}

function selectRole(roleKey: string) {
  if (selectedRole.value === roleKey) return
  selectedRole.value = roleKey
  expanded.value = false
  void nextTick(updateOverflowHint)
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

function updateFilterOverflow() {
  const el = filterBarEl.value
  hasMoreFiltersRight.value = !!el && el.scrollWidth - el.scrollLeft - el.clientWidth > 2
}

function updateOverflowHint() {
  const el = listEl.value
  const scrollable = !!el && expanded.value && sliceResult.value.canToggle
  hasMoreAbove.value = scrollable && el.scrollTop > 2
  hasMoreBelow.value = scrollable && el.scrollHeight - el.scrollTop - el.clientHeight > 2
  updateFilterOverflow()
}

watch(
  () => (props.tasks ?? []).map(t => t.id),
  (nextIds, prevIds) => {
    if (prevIds && isDifferentSubagentDataset(prevIds, nextIds)) {
      selectedRole.value = 'ALL'
      expanded.value = false
    } else if (
      selectedRole.value !== 'ALL'
      && !roleFilters.value.some(f => f.key === selectedRole.value)
    ) {
      selectedRole.value = 'ALL'
    }
    void nextTick(updateOverflowHint)
  },
)

let resizeObserver: ResizeObserver | null = null

onMounted(() => {
  void nextTick(updateOverflowHint)
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => updateOverflowHint())
    if (filterBarEl.value) resizeObserver.observe(filterBarEl.value)
    if (listEl.value) resizeObserver.observe(listEl.value)
  }
})

onUnmounted(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
})

watch(filterBarEl, (next, prev) => {
  if (!resizeObserver) return
  if (prev) resizeObserver.unobserve(prev)
  if (next) resizeObserver.observe(next)
  void nextTick(updateFilterOverflow)
})

defineExpose({ updateOverflowHint })
</script>

<style scoped>
.subagent-panel {
  container-type: inline-size;
  display: flex;
  flex-direction: column;
}

.subagent-empty {
  padding: 6px 0;
  font-size: var(--aw-text-caption);
  color: var(--aw-ink-muted-48);
}

/* 单行轻量文字筛选条：永不换行堆叠，超出时横向轻滑并以右侧渐隐提示 */
.subagent-filters {
  display: flex;
  align-items: center;
  flex-wrap: nowrap;
  gap: 8px;
  margin-bottom: 6px;
  border-bottom: 1px solid var(--aw-divider-soft);
  overflow-x: auto;
  overscroll-behavior-x: contain;
  scrollbar-width: none;
}

.subagent-filters::-webkit-scrollbar {
  display: none;
}

.subagent-filters.has-more-right {
  -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 16px), transparent);
  mask-image: linear-gradient(to right, #000 calc(100% - 16px), transparent);
}

.subagent-filter-tab {
  appearance: none;
  position: relative;
  flex-shrink: 0;
  display: inline-flex;
  align-items: baseline;
  gap: 3px;
  padding: 2px 0 7px;
  border: none;
  background: transparent;
  color: var(--aw-ink-muted-48);
  font-family: inherit;
  font-size: 11.5px;
  letter-spacing: 0;
  line-height: 1.3;
  cursor: pointer;
  white-space: nowrap;
  transition: color 0.15s;
}

.subagent-filter-tab:hover {
  color: var(--aw-ink);
}

.subagent-filter-tab.active {
  color: var(--aw-ink);
  font-weight: 500;
}

.subagent-filter-tab.active::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 1.5px;
  border-radius: 1px;
  background: var(--aw-accent);
}

.filter-label {
  text-transform: lowercase;
}

.filter-count {
  font-family: var(--aw-font-mono);
  font-size: var(--aw-text-micro);
  font-variant-numeric: tabular-nums;
  opacity: 0.72;
}

.subagent-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
  margin-inline: -6px;
}

/* 展开全部历史后内部限高滚动，到顶/到底后自然衔接滚动父级侧栏 */
.subagent-list.is-expanded {
  max-height: 292px;
  overflow-y: auto;
  scrollbar-width: none;
}

.subagent-list.is-expanded::-webkit-scrollbar {
  display: none;
}

/* 与 TodoChecklist 同口径：隐藏滚动条并用上/下双向渐隐表达边缘仍有内容 */
.subagent-list.has-more-above {
  -webkit-mask-image: linear-gradient(to bottom, transparent, #000 16px);
  mask-image: linear-gradient(to bottom, transparent, #000 16px);
}

.subagent-list.has-more-below {
  -webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 16px), transparent);
  mask-image: linear-gradient(to bottom, #000 calc(100% - 16px), transparent);
}

.subagent-list.has-more-above.has-more-below {
  -webkit-mask-image: linear-gradient(to bottom, transparent, #000 16px, #000 calc(100% - 16px), transparent);
  mask-image: linear-gradient(to bottom, transparent, #000 16px, #000 calc(100% - 16px), transparent);
}

.subagent-item {
  appearance: none;
  border: none;
  background: transparent;
  width: 100%;
  text-align: left;
  font-family: inherit;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 2px;
  padding: 6px 8px;
  border-radius: var(--aw-radius-sm);
  cursor: pointer;
  transition: background-color 0.15s;
}

.subagent-item:hover {
  background: var(--aw-surface-hover);
}

.subagent-item.active {
  background: var(--aw-primary-soft);
}

.subagent-item.active .subagent-title {
  color: var(--aw-accent);
  font-weight: 500;
}

.subagent-item:focus-visible {
  outline: 1px solid var(--aw-accent);
  outline-offset: -1px;
}

.subagent-item-main {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  width: 100%;
}

.subagent-phase-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--aw-ink-muted-48);
}

.subagent-phase-dot.running {
  background: var(--aw-accent);
  animation: subagent-pulse 1.5s ease-in-out infinite;
}

.subagent-phase-dot.waiting { background: var(--aw-status-waiting); }
.subagent-phase-dot.completed { background: var(--aw-status-success); }
.subagent-phase-dot.failed { background: var(--aw-status-danger); }
.subagent-phase-dot.cancelled,
.subagent-phase-dot.idle { background: var(--aw-ink-muted-48); }

@keyframes subagent-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}

@media (prefers-reduced-motion: reduce) {
  .subagent-phase-dot.running {
    animation: none;
  }
}

.subagent-title {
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

/* 元数据退居轻量次行（无灰底药丸），桌面与窄屏均不侵占标题宽度 */
.subagent-item-meta {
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

.subagent-type {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-transform: lowercase;
}

.subagent-meta-sep {
  flex-shrink: 0;
  opacity: 0.55;
}

.subagent-elapsed {
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

/* 极简幽灵折展入口：无虚线框，窄屏单行居中不折字 */
.subagent-toggle-btn {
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

.subagent-toggle-btn:hover {
  background: var(--aw-surface-hover);
  color: var(--aw-ink);
}

.subagent-toggle-chevron {
  flex-shrink: 0;
  transition: transform 0.16s ease;
}

.subagent-toggle-chevron.expanded {
  transform: rotate(180deg);
}

/* 移动端（右栏 140px）或拖窄侧栏：收紧边距与字号，把最大宽度留给标题 */
@container (max-width: 170px) {
  .subagent-filters {
    gap: 8px;
  }

  .subagent-list {
    margin-inline: -4px;
  }

  .subagent-item {
    padding: 5px 6px;
  }

  .subagent-item-main {
    gap: 6px;
  }

  .subagent-title {
    font-size: 13px;
  }

  .subagent-item-meta {
    padding-left: 12px;
    font-size: 10.5px;
  }
}
</style>
