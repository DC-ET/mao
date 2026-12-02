<template>
  <div class="subagent-panel">
    <div v-if="!tasks || tasks.length === 0" class="subagent-empty">
      暂无子代理
    </div>
    <template v-else>
      <div
        v-if="roleFilters.length > 0"
        class="subagent-filters"
        role="group"
        aria-label="按类型筛选子代理"
      >
        <button
          v-for="filter in roleFilters"
          :key="filter.key"
          type="button"
          class="subagent-filter-chip"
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
          <span class="subagent-item-meta">
            <span
              v-if="task.agentType && selectedRole === 'ALL'"
              class="subagent-type"
            >{{ task.agentType }}</span>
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
        {{ expanded ? '收起历史子代理' : `展开其余 ${sliceResult.hiddenCount} 个子代理` }}
      </button>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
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

const listEl = ref<HTMLElement | null>(null)
const selectedRole = ref<string>('ALL')
const expanded = ref(false)
const hasMoreBelow = ref(false)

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

function updateOverflowHint() {
  const el = listEl.value
  hasMoreBelow.value = !!el
    && expanded.value
    && sliceResult.value.canToggle
    && el.scrollHeight - el.scrollTop - el.clientHeight > 2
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

onMounted(() => void nextTick(updateOverflowHint))

defineExpose({ updateOverflowHint })
</script>

<style scoped>
.subagent-panel {
  display: flex;
  flex-direction: column;
}

.subagent-empty {
  padding: 8px 4px;
  font-size: var(--aw-text-caption);
  color: var(--aw-ink-muted-48);
}

.subagent-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: 8px;
}

.subagent-filter-chip {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-pill);
  background: transparent;
  color: var(--aw-ink-muted-64);
  font-family: inherit;
  font-size: var(--aw-text-micro);
  line-height: 1.5;
  cursor: pointer;
  transition: background-color 0.15s, border-color 0.15s, color 0.15s;
}

.subagent-filter-chip:hover {
  background: var(--aw-surface-hover);
  color: var(--aw-ink);
}

.subagent-filter-chip.active {
  background: var(--aw-primary-soft);
  border-color: var(--aw-primary-line);
  color: var(--aw-accent);
  font-weight: 500;
}

.filter-label {
  text-transform: lowercase;
}

.filter-count {
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  opacity: 0.78;
}

.subagent-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

/* 展开全部历史后内部限高滚动，避免大量子代理把右侧检查器拉成数屏 */
.subagent-list.is-expanded {
  max-height: 264px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: none;
}

.subagent-list.is-expanded::-webkit-scrollbar {
  display: none;
}

/* 与 TodoChecklist 同口径：隐藏滚动条并用底部渐隐表达下方还有更多 */
.subagent-list.has-more-below {
  -webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 14px), transparent);
  mask-image: linear-gradient(to bottom, #000 calc(100% - 14px), transparent);
}

.subagent-item {
  appearance: none;
  border: none;
  background: transparent;
  width: 100%;
  text-align: left;
  font-family: inherit;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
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
  flex: 1;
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
  font-size: var(--aw-text-caption);
  color: var(--aw-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  letter-spacing: var(--aw-tracking);
}

.subagent-item-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}

.subagent-type {
  max-width: 64px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 1px 5px;
  border-radius: var(--aw-radius-xs);
  background: var(--aw-canvas-parchment);
  font-family: var(--aw-font-mono);
  font-size: var(--aw-text-micro);
  line-height: 1.4;
  color: var(--aw-ink-muted-64);
  text-transform: lowercase;
}

.subagent-elapsed {
  font-family: var(--aw-font-mono);
  font-size: var(--aw-text-micro);
  color: var(--aw-ink-muted-48);
  font-variant-numeric: tabular-nums;
  letter-spacing: var(--aw-tracking);
  white-space: nowrap;
}

.subagent-toggle-btn {
  appearance: none;
  width: 100%;
  margin-top: 6px;
  padding: 5px 8px;
  border: 1px dashed var(--aw-hairline);
  border-radius: var(--aw-radius-sm);
  background: transparent;
  color: var(--aw-ink-muted-64);
  font-family: inherit;
  font-size: var(--aw-text-fine);
  cursor: pointer;
  transition: background-color 0.15s, color 0.15s, border-color 0.15s;
}

.subagent-toggle-btn:hover {
  background: var(--aw-surface-hover);
  color: var(--aw-ink);
  border-color: var(--aw-ink-muted-40);
}
</style>
