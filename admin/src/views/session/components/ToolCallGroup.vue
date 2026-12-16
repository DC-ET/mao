<template>
  <!-- 单工具直接展开卡片，避免组头和卡片头重复。 -->
  <div v-if="toolCalls.length === 1" class="tool-call-group">
    <ToolCallCard
      :tool-call="toolCalls[0]"
      standalone
      @open-subagent="forwardOpenSubagent"
      @open-file="emit('open-file', $event)"
    />
  </div>
  <div v-else class="tool-call-group">
    <button
      type="button"
      class="group-header tool-group-header"
      :aria-expanded="isExpanded"
      :aria-label="`${isExpanded ? '收起' : '展开'}工具调用组：${groupSummary}`"
      @click="isExpanded = !isExpanded"
    >
      <div class="group-info">
        <el-icon class="group-icon" :size="14"><Search /></el-icon>
        <span class="group-summary">{{ groupSummary }}</span>
      </div>
      <div class="group-status">
        <span v-if="runningStartedAtMs != null" class="group-elapsed" title="组内最早开始调用的执行耗时">
          {{ elapsedText }}
        </span>
        <span v-if="hasRunning" class="status-spinner" aria-hidden="true"></span>
        <span class="group-status-label">{{ groupStatus }}</span>
        <el-icon class="expand-icon" :class="{ expanded: isExpanded }"><ArrowDown /></el-icon>
      </div>
    </button>
    <div v-if="isExpanded" class="group-body">
      <ToolCallCard
        v-for="tc in toolCalls"
        :key="tc.id"
        :tool-call="tc"
        @open-subagent="forwardOpenSubagent"
        @open-file="emit('open-file', $event)"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { Search, ArrowDown } from '@element-plus/icons-vue'
import type { ToolCall } from '../types/chat'
import { getToolDisplayName } from '../utils/toolDisplay'
import ToolCallCard from './ToolCallCard.vue'

const props = defineProps<{ toolCalls: ToolCall[] }>()

const emit = defineEmits<{
  (e: 'open-subagent', sessionId: string | number): void
  (e: 'open-file', path: string): void
}>()

function forwardOpenSubagent(payload: string | number | { childSessionId: string | number; title?: string }) {
  emit('open-subagent', typeof payload === 'object' ? payload.childSessionId : payload)
}

const isExpanded = ref(false)
const nowMs = ref(Date.now())
let timer: ReturnType<typeof setInterval> | null = null

const hasRunning = computed(() => props.toolCalls.some(tc => tc.status === 'running' || tc.status === 'pending'))
const hasError = computed(() => props.toolCalls.some(tc => tc.status === 'error'))
const groupStatus = computed(() => hasRunning.value ? '执行中' : hasError.value ? '有调用失败' : '已完成')

/** 组头仅取仍在执行、最早开始的调用；完成调用不继续撑住计时。 */
const runningStartedAtMs = computed(() => {
  let earliest: number | null = null
  for (const tc of props.toolCalls) {
    if (tc.status !== 'running' && tc.status !== 'pending') continue
    if (tc.startedAtMs == null || !Number.isFinite(tc.startedAtMs)) continue
    if (earliest == null || tc.startedAtMs < earliest) earliest = tc.startedAtMs
  }
  return earliest
})

const elapsedText = computed(() => {
  if (runningStartedAtMs.value == null) return ''
  const totalSeconds = Math.max(0, Math.floor((nowMs.value - runningStartedAtMs.value) / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
})

watch(runningStartedAtMs, startedAt => {
  if (timer != null) {
    clearInterval(timer)
    timer = null
  }
  nowMs.value = Date.now()
  if (startedAt != null) timer = setInterval(() => { nowMs.value = Date.now() }, 1000)
}, { immediate: true })

onBeforeUnmount(() => {
  if (timer != null) clearInterval(timer)
})

const groupSummary = computed(() => {
  const tools = props.toolCalls
  if (tools.length === 0) return ''
  if (tools.length === 1 && tools[0].summary) return tools[0].summary

  const labelCounts = new Map<string, number>()
  for (const tc of tools) {
    const label = getToolDisplayName(tc.name, tc.input)
    labelCounts.set(label, (labelCounts.get(label) || 0) + 1)
  }

  const parts: string[] = []
  for (const [displayName, count] of labelCounts) {
    parts.push(count > 1 ? `${count}次${displayName}` : displayName)
  }
  return parts.join('、')
})
</script>

<style scoped>
.tool-call-group {
  margin-top: 2px;
}

.group-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 5px;
  border: none;
  font: inherit;
  text-align: left;
  cursor: pointer;
  user-select: none;
  border-radius: 4px;
  background: none;
  transition: background 0.15s;
}

.group-header:hover {
  background: var(--el-fill-color-light);
}

.group-header:focus-visible {
  outline: 2px solid var(--el-color-primary-light-5);
  outline-offset: -2px;
}

.group-info {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}

.group-icon {
  color: var(--el-text-color-secondary);
  flex-shrink: 0;
}

.group-summary {
  font-size: 13px;
  color: var(--el-text-color-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.group-status {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.group-status-label,
.group-elapsed {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  font-variant-numeric: tabular-nums;
}

.status-spinner {
  width: 14px;
  height: 14px;
  border: 2px solid var(--el-border-color);
  border-top-color: var(--el-color-primary);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

.expand-icon {
  color: var(--el-text-color-secondary);
  transition: transform 0.2s;
  font-size: 12px;
  transform: rotate(-90deg);
}

.expand-icon.expanded {
  transform: rotate(0deg);
}
</style>
