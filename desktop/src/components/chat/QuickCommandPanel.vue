<template>
  <div v-if="visible" ref="rootRef" class="quick-command-panel" :class="{ 'is-placement-bottom': placement === 'bottom' }" @mousedown.prevent>
    <div v-if="filteredItems.length === 0" class="panel-empty">
      未找到匹配的指令
    </div>
    <template v-else>
      <div v-if="filteredSkills.length > 0" class="panel-group">
        <div class="group-label">技能</div>
        <el-tooltip
          v-for="(item, idx) in filteredSkills"
          :key="'skill-' + item.name"
          :content="item.description || item.name"
          placement="top-start"
          :fallback-placements="['top', 'top-end', 'right-start', 'right']"
          :show-after="300"
          :disabled="!item.description"
          popper-class="quick-command-tip"
        >
          <div
            class="panel-item"
            :class="{ active: selectedIndex === getGlobalIndex('skill', idx) }"
            @mouseenter="selectedIndex = getGlobalIndex('skill', idx)"
            @click="selectItem(item)"
          >
            <span class="item-name">{{ item.name }}</span>
            <span v-if="item.description" class="item-desc">{{ item.description }}</span>
          </div>
        </el-tooltip>
      </div>
      <div v-if="filteredCommands.length > 0" class="panel-group">
        <div class="group-label">我的指令</div>
        <el-tooltip
          v-for="(item, idx) in filteredCommands"
          :key="'command-' + item.name"
          :content="item.description || item.name"
          placement="top-start"
          :fallback-placements="['top', 'top-end', 'right-start', 'right']"
          :show-after="300"
          :disabled="!item.description"
          popper-class="quick-command-tip"
        >
          <div
            class="panel-item"
            :class="{ active: selectedIndex === getGlobalIndex('command', idx) }"
            @mouseenter="selectedIndex = getGlobalIndex('command', idx)"
            @click="selectItem(item)"
          >
            <span class="item-name">{{ item.name }}</span>
            <span v-if="item.description" class="item-desc">{{ item.description }}</span>
          </div>
        </el-tooltip>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick } from 'vue'
import type { QuickCommand } from '../../types/quick-command'
import { isSingleNamePrefixMatch } from '../../utils/quick-command-match'

const props = defineProps<{
  visible: boolean
  skills: QuickCommand[]
  commands: QuickCommand[]
  filter: string
  /** 弹出方向（技术方案 2026-11-12 §4.2）：默认向上；编辑态短会话翻转向下 */
  placement?: 'top' | 'bottom'
}>()

const emit = defineEmits<{
  select: [item: QuickCommand]
  close: []
}>()

const selectedIndex = ref(0)
// 用自身根节点滚动选中项：编辑态与主输入框的面板可能同时挂载，
// document.querySelector 会串台滚错元素（技术方案 2026-11-12 §4.2-3 修复）
const rootRef = ref<HTMLElement | null>(null)

const filteredSkills = computed(() => {
  if (!props.filter) return props.skills
  const q = props.filter.toLowerCase()
  return props.skills.filter(s => {
    const nameMatch = s.name.toLowerCase().includes(q)
    const descMatch = s.description && s.description.toLowerCase().includes(q)
    return nameMatch || descMatch
  })
})

const filteredCommands = computed(() => {
  if (!props.filter) return props.commands
  const q = props.filter.toLowerCase()
  return props.commands.filter(c => {
    const nameMatch = c.name.toLowerCase().includes(q)
    const descMatch = c.description && c.description.toLowerCase().includes(q)
    return nameMatch || descMatch
  })
})

const filteredItems = computed(() => [...filteredSkills.value, ...filteredCommands.value])

function getGlobalIndex(group: 'skill' | 'command', localIndex: number): number {
  if (group === 'skill') return localIndex
  return filteredSkills.value.length + localIndex
}

watch(() => props.visible, (val) => {
  if (val) selectedIndex.value = 0
})

watch(() => props.filter, () => {
  selectedIndex.value = 0
})

function selectItem(item: QuickCommand) {
  emit('select', item)
}

function moveUp() {
  if (filteredItems.value.length === 0) return
  selectedIndex.value = (selectedIndex.value - 1 + filteredItems.value.length) % filteredItems.value.length
  scrollToSelected()
}

function moveDown() {
  if (filteredItems.value.length === 0) return
  selectedIndex.value = (selectedIndex.value + 1) % filteredItems.value.length
  scrollToSelected()
}

function confirmSelection() {
  if (filteredItems.value.length === 0) return
  const item = filteredItems.value[selectedIndex.value]
  if (item) selectItem(item)
}

/**
 * 列表是否只剩「一个名称前缀命中项」：自动补全面板未浏览时 Enter 据此回填（ChatInput 的唯一匹配规则）。
 * 必须同时要求名称以过滤词开头——面板本身按「名称或描述 includes」过滤，只靠描述命中的单条
 * （正文里出现 run / review 这类常见词）不应抢 Enter，否则又回到劫持发送的老问题。
 */
function singleMatch(): boolean {
  return isSingleNamePrefixMatch(filteredItems.value, props.filter)
}

function scrollToSelected() {
  nextTick(() => {
    const panel = rootRef.value
    const active = panel?.querySelector('.panel-item.active')
    if (active) {
      active.scrollIntoView({ block: 'nearest' })
    }
  })
}

defineExpose({ moveUp, moveDown, confirmSelection, singleMatch })
</script>

<style scoped>
.quick-command-panel {
  position: absolute;
  bottom: 100%;
  left: 0;
  right: 0;
  max-height: 320px;
  overflow-y: auto;
  background: var(--aw-canvas);
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-sm);
  box-shadow: var(--aw-shadow-popover);
  z-index: 100;
  margin-bottom: 4px;
}

[data-theme="dark"] .quick-command-panel {
  background: var(--aw-canvas-parchment);
}

/* 翻转向下（技术方案 2026-11-12 §4.2）：编辑态短会话向上弹出会被 .messages 滚动容器裁掉 */
.quick-command-panel.is-placement-bottom {
  bottom: auto;
  top: 100%;
  margin-bottom: 0;
  margin-top: 4px;
}

.panel-empty {
  padding: 16px;
  text-align: center;
  font-size: var(--aw-text-fine);
  color: var(--aw-ink-muted-48);
}

.panel-group {
  padding: 4px 0;
}

.panel-group + .panel-group {
  border-top: 1px solid var(--aw-divider-soft);
}

.group-label {
  padding: 6px 14px 2px;
  font-size: var(--aw-text-fine);
  font-weight: 600;
  color: var(--aw-ink-muted-48);
  text-transform: uppercase;
  letter-spacing: var(--aw-tracking);
}

.panel-item {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 6px 14px;
  cursor: pointer;
  transition: background 0.1s;
  border-radius: 4px;
  margin: 0 4px;
}

.panel-item:hover,
.panel-item.active {
  background: var(--aw-canvas-parchment);
}

[data-theme="dark"] .panel-item:hover,
[data-theme="dark"] .panel-item.active {
  background: rgba(255, 255, 255, 0.06);
}

.item-name {
  font-size: var(--aw-text-caption);
  font-weight: 500;
  color: var(--aw-ink);
  flex-shrink: 0;
}

.item-desc {
  font-size: var(--aw-text-fine);
  color: var(--aw-ink-muted-48);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.quick-command-tip {
  max-width: 360px;
  word-break: break-word;
}
</style>
