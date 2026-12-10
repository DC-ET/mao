<template>
  <Transition name="run-indicator-collapse">
    <div v-if="visible" class="run-indicator" role="status" aria-live="polite">
      <div class="run-indicator-row" :class="[`is-${kind}`, { 'is-retry': !!retry }]">
        <span v-if="retry" class="run-indicator-spinner" aria-hidden="true"></span>
        <span v-else class="run-indicator-pulse mao-breath" aria-hidden="true"></span>
        <span class="run-indicator-text" :title="rowText">{{ rowText }}</span>
      </div>
    </div>
  </Transition>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { LlmRetryInfo } from '../../stores/session'
import type { RunIndicatorKind } from './runIndicator'

const props = defineProps<{
  /** 执行期间常驻为 true；结束/加载历史时淡出收起 */
  visible: boolean
  kind: RunIndicatorKind
  /** 状态文案（runIndicatorStatus 派生） */
  text: string
  /** LLM 重试提示：与状态文案同行替换，不改变行高 */
  retry?: LlmRetryInfo | null
}>()

const rowText = computed(() => {
  const r = props.retry
  if (!r?.attempt) return props.text
  return `上游响应异常${r.statusCode ? `（HTTP ${r.statusCode}）` : ''}，正在第 ${r.attempt}/${r.maxRetries} 次重试，${r.delaySeconds} 秒后继续…`
})
</script>

<style scoped>
/* 固定高度常驻：执行期间高度恒定，列表底部不再随显隐跳动；
   结束时靠 Transition 淡出 + 收起，一次性平滑回落。 */
.run-indicator {
  width: 100%;
  max-height: 30px;
  overflow: hidden;
}

.run-indicator-row {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 28px;
  min-width: 0;
}

.run-indicator-pulse {
  flex-shrink: 0;
  width: 7px;
  height: 7px;
  margin-left: 3px;
  border-radius: 50%;
  background: var(--aw-primary, #5b7f9e);
}

.run-indicator-spinner {
  flex-shrink: 0;
  width: 11px;
  height: 11px;
  margin-left: 1px;
  border: 2px solid color-mix(in srgb, var(--aw-warning, #e6a23c) 30%, transparent);
  border-top-color: var(--aw-warning, #e6a23c);
  border-radius: 50%;
  animation: run-indicator-spin 0.8s linear infinite;
}

@keyframes run-indicator-spin {
  to { transform: rotate(360deg); }
}

.run-indicator-text {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: var(--aw-text-caption, 12px);
  line-height: 1.5;
  color: var(--aw-ink-muted-48);
}

/* 等待用户动作时加重语气，与「机器还在跑」区分 */
.run-indicator-row.is-waiting-answer .run-indicator-text,
.run-indicator-row.is-waiting-approval .run-indicator-text {
  color: var(--aw-primary, #5b7f9e);
}

.run-indicator-row.is-waiting-answer .run-indicator-pulse,
.run-indicator-row.is-waiting-approval .run-indicator-pulse {
  background: var(--aw-primary, #5b7f9e);
}

/* 重试态：spinner + 警示色文案（同行替换状态文案，行高不变） */
.run-indicator-row.is-retry .run-indicator-text {
  color: var(--aw-warning, #e6a23c);
}

.run-indicator-collapse-enter-active {
  transition: opacity 0.2s ease, max-height 0.25s ease;
}

.run-indicator-collapse-leave-active {
  transition: opacity 0.18s ease, max-height 0.22s ease;
}

.run-indicator-collapse-enter-from,
.run-indicator-collapse-leave-to {
  opacity: 0;
  max-height: 0;
}

@media (prefers-reduced-motion: reduce) {
  .run-indicator-spinner {
    animation: none;
  }

  .run-indicator-collapse-enter-active,
  .run-indicator-collapse-leave-active {
    transition: none;
  }
}
</style>
