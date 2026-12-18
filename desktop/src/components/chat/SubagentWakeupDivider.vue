<template>
  <div
    class="subagent-wakeup-divider"
    role="status"
    :aria-label="fullLabel"
  >
    <span class="subagent-wakeup-line" aria-hidden="true"></span>
    <span class="subagent-wakeup-pill">
      <span
        class="subagent-wakeup-dot"
        :class="{ 'has-failure': hasFailure }"
        aria-hidden="true"
      ></span>
      <span class="subagent-wakeup-text">
        <template v-if="trigger.subagents.length > 0">
          <span>子代理</span>
          <template
            v-for="(item, idx) in trigger.subagents"
            :key="`${item.eventId ?? item.executionId}-${idx}`"
          >
            <button
              v-if="canOpenSubagent(item)"
              type="button"
              class="subagent-wakeup-link"
              :title="`点击查看子代理「${item.name}」详情`"
              :aria-label="`查看子代理「${item.name}」详情`"
              @click="openItem(item)"
            >「{{ item.name }}」</button>
            <span v-else class="subagent-wakeup-name">「{{ item.name }}」</span>
          </template>
          <span>已回传结果</span>
        </template>
        <template v-else>
          <span>子代理已回传结果</span>
        </template>
        <span class="subagent-wakeup-sep" aria-hidden="true">·</span>
        <span class="subagent-wakeup-action">自动唤醒主代理</span>
      </span>
    </span>
    <span class="subagent-wakeup-line" aria-hidden="true"></span>
  </div>
</template>

<script setup lang="ts">
import { computed, inject } from 'vue'
import type { SubagentResultTriggerItem, SubagentResultWakeupTrigger } from '@mao/contracts'
import { formatSubagentWakeupText } from '../../utils/messageTriggerSource'

const props = withDefaults(defineProps<{
  trigger: SubagentResultWakeupTrigger
  hideSubagentProcess?: boolean
}>(), {
  hideSubagentProcess: false,
})

const openSubagent = inject<((payload: { childSessionId: number; title?: string }) => void) | null>('openSubagent', null)

const fullLabel = computed(() => formatSubagentWakeupText(props.trigger))

const hasFailure = computed(() =>
  props.trigger.subagents.some(item => item.outcome === 'FAILED')
)

function canOpenSubagent(item: SubagentResultTriggerItem): boolean {
  return !props.hideSubagentProcess && item.childSessionId != null && openSubagent != null
}

function openItem(item: SubagentResultTriggerItem) {
  if (!canOpenSubagent(item) || item.childSessionId == null || !openSubagent) return
  openSubagent({ childSessionId: item.childSessionId, title: item.name })
}
</script>

<style scoped>
.subagent-wakeup-divider {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 16px 0 12px;
  padding: 0 4px;
}

.subagent-wakeup-line {
  flex: 1;
  min-width: 16px;
  height: 1px;
  background: var(--aw-hairline);
}

.subagent-wakeup-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 4px 12px;
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-pill);
  background: var(--aw-surface-pearl, var(--aw-canvas-parchment));
  color: var(--aw-ink-muted-64);
  font-size: var(--aw-text-fine);
  line-height: 1.5;
  letter-spacing: var(--aw-tracking);
}

.subagent-wakeup-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--aw-primary);
  flex-shrink: 0;
}

.subagent-wakeup-dot.has-failure {
  background: var(--aw-warning);
}

.subagent-wakeup-text {
  display: inline;
  text-align: center;
  word-break: break-word;
}

.subagent-wakeup-name {
  color: var(--aw-ink);
  font-weight: 500;
}

.subagent-wakeup-link {
  font: inherit;
  font-weight: 500;
  color: var(--aw-ink);
  background: none;
  border: 0;
  padding: 0;
  cursor: pointer;
  border-radius: 3px;
  transition: color 0.15s;
}

.subagent-wakeup-link:hover {
  color: var(--aw-primary);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.subagent-wakeup-link:focus-visible {
  outline: 1px solid var(--aw-primary);
  outline-offset: 1px;
}

.subagent-wakeup-sep {
  margin: 0 5px;
  color: var(--aw-ink-muted-40);
}

.subagent-wakeup-action {
  color: var(--aw-ink-muted-48);
}

:root[data-theme="dark"] .subagent-wakeup-link:hover {
  color: var(--aw-primary-on-dark);
}
</style>
