<template>
  <Transition name="run-indicator-collapse">
    <div v-if="visible" class="run-indicator" role="status" aria-live="polite">
      <div class="run-indicator-row" :data-tone="tone">
        <span class="run-indicator-text" :title="rowText">{{ bodyText }}</span>
        <span class="run-ellipsis" aria-hidden="true">
          <i></i>
          <i></i>
          <i></i>
        </span>
      </div>
    </div>
  </Transition>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { LlmRetryInfo } from '../../stores/session'
import { runIndicatorTone, stripTrailingEllipsis, type RunIndicatorKind } from './runIndicator'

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

/** 文案自带的「…」换成组件末尾的溶解动效点，正文只留实义词 */
const bodyText = computed(() => stripTrailingEllipsis(rowText.value))

/** 色彩语义（runIndicatorTone）：灰=机器在忙，橙=重试异常 */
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
  gap: 3px;
  height: 28px;
  min-width: 0;
}

.run-indicator-text {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 13px;
  line-height: 28px;
  letter-spacing: 0.01em;
  color: var(--aw-ink-muted-48);
  transition: color 0.35s ease;
}

/* 省略号溶解：动效收进文字末尾，三个点只做透明度起伏（无位移），
   高亮自左向右依次传递 —— 表达「还在等」而不是「在蹦跳」。
   尺寸对齐原生省略号（4px / 4px）；原生省略号墨迹中心在基线上方 1.5px，
   即行内 17.5px，而 flex 居中落在 14px，故下移 3.5px 贴回基线。 */
.run-ellipsis {
  display: inline-flex;
  gap: 4px;
  flex-shrink: 0;
  position: relative;
  top: 3.5px;
}

.run-ellipsis i {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--aw-ink-muted-48);
  transition: background 0.35s ease;
  animation: run-dissolve 1.8s ease-in-out infinite;
}

.run-ellipsis i:nth-child(2) { animation-delay: 0.24s; }
.run-ellipsis i:nth-child(3) { animation-delay: 0.48s; }

@keyframes run-dissolve {
  0%, 62%, 100% { opacity: 0.16; }
  28%, 42%      { opacity: 1; }
}

/* 重试异常：全组件唯一保留橙色的时刻 */
.run-indicator-row[data-tone="warn"] .run-indicator-text { color: var(--aw-warning, #ff9f0a); }
.run-indicator-row[data-tone="warn"] .run-ellipsis i { background: var(--aw-warning, #ff9f0a); }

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
  .run-ellipsis i {
    animation: none;
    opacity: 0.6;
  }

  .run-indicator-collapse-enter-active,
  .run-indicator-collapse-leave-active {
    transition: none;
  }
}
</style>
