<template>
  <!-- 单工具组：组头与卡片头信息完全重复（同一 summary、同一个收起箭头），留着只会让
       「看内容」多点一下。直接渲染卡片，一次点击即展开；卡片头带 standalone 样式充当组壳
       （点击热区 / 悬停反馈 / 图标与多调用组头同口径），状态徽标比组头还全。 -->
  <div v-if="toolCalls.length === 1" class="tool-call-group">
    <ToolCallCard :tool-call="toolCalls[0]" :hide-process="hideProcess" standalone />
  </div>
  <div v-else class="tool-call-group">
    <div
      class="tool-group-header"
      role="button"
      tabindex="0"
      :aria-expanded="isExpanded"
      :aria-label="groupSummary"
      @click="toggleExpand"
      @keydown="onHeaderKeydown"
    >
      <div class="group-info">
        <el-icon class="tool-group-icon" :size="14"><component :is="groupIcon" /></el-icon>
        <span class="group-summary">{{ groupSummary }}</span>
      </div>
      <div class="group-status">
        <ToolCallElapsed v-if="runningStartedAtMs != null" :started-at-ms="runningStartedAtMs" />
        <span v-if="hasRunning" class="status-spinner"></span>
        <el-icon
          class="expand-icon"
          :class="{ expanded: isExpanded }"
        ><ArrowDown /></el-icon>
      </div>
    </div>
    <div v-if="isExpanded" class="group-body">
      <ToolCallCard
        v-for="tc in toolCalls"
        :key="tc.id"
        :tool-call="tc"
        :hide-process="hideProcess"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue'
import { ArrowDown } from '@element-plus/icons-vue'
import type { ToolCall } from '../../composables/useChat'
import { getToolDisplayName } from '../../utils/toolDisplay'
import { getToolIcon } from '../../utils/toolIcons'
import ToolCallCard from './ToolCallCard.vue'
import ToolCallElapsed from './ToolCallElapsed.vue'

const props = withDefaults(defineProps<{
  toolCalls: ToolCall[]
  hideProcess?: boolean
}>(), {
  hideProcess: false
})

const isExpanded = ref(false)

const hasRunning = computed(() =>
  props.toolCalls.some(tc => tc.status === 'running' || tc.status === 'pending')
)

/**
 * 组头耗时：取组内仍在执行、最早开始的那个调用（已成功/失败的不参与——它们的耗时到结果
 * 事件即停，不该继续撑住组头）。无 running 调用、或 running 调用没有起表时刻（如审批等待
 * 中的历史态）时为 null，组头只留 spinner。并行调用各自在卡片行显示自己的耗时。
 */
const runningStartedAtMs = computed(() => {
  let earliest: number | null = null
  for (const tc of props.toolCalls) {
    if (tc.status !== 'running' && tc.status !== 'pending') continue
    if (tc.startedAtMs == null) continue
    if (earliest == null || tc.startedAtMs < earliest) earliest = tc.startedAtMs
  }
  return earliest
})

const groupIcon = computed(() => getToolIcon(props.toolCalls[0]?.name ?? '', props.toolCalls[0]?.input))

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

  return `${parts.join('、')}`
})

function toggleExpand() {
  isExpanded.value = !isExpanded.value
}

/** 组头键盘可达：Enter / Space 等价点击。 */
function onHeaderKeydown(e: KeyboardEvent) {
  if (e.key !== 'Enter' && e.key !== ' ') return
  e.preventDefault()
  toggleExpand()
}
</script>

<style scoped>
.tool-call-group {
  margin-top: 2px;
}

.tool-group-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 5px 5px;
  cursor: pointer;
  user-select: none;
  border-radius: var(--aw-radius-sm);
  transition: background 0.15s;
}

.tool-group-header:hover {
  background: var(--panel-hover);
}

.tool-group-header:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--aw-primary-ring);
}

.group-info {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}

.tool-group-icon {
  color: var(--aw-ink-muted-48);
  flex-shrink: 0;
}

.group-summary {
  font-size: var(--aw-text-caption);
  color: var(--aw-ink-muted-48);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  letter-spacing: var(--aw-tracking);
}

.group-status {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.status-spinner {
  width: 14px;
  height: 14px;
  border: 2px solid var(--aw-hairline);
  border-top-color: var(--aw-primary);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

.expand-icon {
  color: var(--aw-ink-muted-48);
  transition: transform 0.2s;
  font-size: 12px;
  transform: rotate(-90deg);
}

.expand-icon.expanded {
  transform: rotate(0deg);
}

</style>
