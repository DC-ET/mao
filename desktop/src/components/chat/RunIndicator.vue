<template>
  <Transition name="run-indicator-collapse">
    <div v-if="visible" class="run-indicator" role="status" aria-live="polite">
      <div class="run-indicator-row" :data-tone="tone">
        <span class="run-dots" aria-hidden="true">
          <i></i>
          <i></i>
          <i></i>
        </span>
        <span class="run-indicator-text" :title="rowText">{{ rowText }}</span>
      </div>
    </div>
  </Transition>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { LlmRetryInfo } from '../../stores/session'
import { runIndicatorTone, type RunIndicatorKind } from './runIndicator'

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

/** 色彩语义（runIndicatorTone）：灰=机器在忙，蓝=等你动作，橙=重试异常 */
const tone = computed(() => runIndicatorTone(props.kind, !!props.retry?.attempt))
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
  gap: 12px;
  height: 28px;
  min-width: 0;
}

/* 流光三点：波浪起伏（translateY + opacity），非生硬缩放跳动 */
.run-dots {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 14px;
  flex-shrink: 0;
}

.run-dots i {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--aw-ink-muted-48);
  transition: background 0.35s ease;
  animation: run-wave 1.35s ease-in-out infinite;
}

.run-dots i:nth-child(2) { animation-delay: 0.16s; }
.run-dots i:nth-child(3) { animation-delay: 0.32s; }

@keyframes run-wave {
  0%, 60%, 100% { transform: translateY(0); opacity: 0.3; }
  30%           { transform: translateY(-5px); opacity: 1; }
}

.run-indicator-text {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 13px;
  line-height: 1.5;
  letter-spacing: 0.01em;
  color: var(--aw-ink-muted-48);
  transition: color 0.35s ease;
}

/* 重试异常：全组件唯一保留橙色的时刻 */
.run-indicator-row[data-tone="warn"] .run-dots i { background: var(--aw-warning, #ff9f0a); }
.run-indicator-row[data-tone="warn"] .run-indicator-text { color: var(--aw-warning, #ff9f0a); }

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
  .run-dots i {
    animation: none;
  }

  .run-indicator-collapse-enter-active,
  .run-indicator-collapse-leave-active {
    transition: none;
  }
}
</style>
