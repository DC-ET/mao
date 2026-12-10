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
  /* 流光两色：基色 = 常态文字色，高光 = 同色系更深（亮色）/ 更亮（暗色），
     两个 token 在两套主题下各自朝正确方向偏移，无需按主题分别声明 */
  --run-base: var(--aw-ink-muted-48);
  --run-shine: var(--aw-ink-muted-80);
}

.run-indicator-row[data-tone="warn"] {
  --run-base: var(--aw-warning, #ff9f0a);
  --run-shine: #ffd08a;
}

/* 文字流光：高光自左向右扫过整句后从句尾流出。
   背景宽 270% → 高光中心 x/W = -0.35 + 1.7p（p 为周期进度），
   波段半宽 0.324W，周期首尾都完全离开文字，循环回绕无跳变。
   linear 时序：相位与位置严格线性，才能和末尾的点精确对齐。 */
.run-indicator-text {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 13px;
  line-height: 28px;
  letter-spacing: 0.01em;
  color: var(--run-base);
  background: linear-gradient(
    90deg,
    var(--run-base) 0%,
    var(--run-base) 38%,
    var(--run-shine) 50%,
    var(--run-base) 62%,
    var(--run-base) 100%
  );
  background-size: 270% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  animation: run-shine 2.4s linear infinite;
}

@keyframes run-shine {
  0%   { background-position: 100% 0; }
  100% { background-position: 0% 0; }
}

/* 省略号接光：与流光同为 2.4s 周期。高光越过句尾（p = 0.794）后，
   三个点依次亮起并保持，再一起暗掉 —— 读起来是「光流进省略号」一个动作。
   要让点在「此刻之后」亮起须用负延迟把 keyframe 0% 推到 1.97s：
   delay = -(2.4 - 1.97) = -0.43s。相位由 background-position 百分比决定，
   与文案长度无关（实测 105px 与 358px 文本下点起亮时高光均在 1.09~1.10 倍文本宽）。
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
  background: var(--run-base);
  animation: run-ellipsis 2.4s ease-in-out infinite;
}

.run-ellipsis i:nth-child(1) { animation-delay: -0.43s; }
.run-ellipsis i:nth-child(2) { animation-delay: -0.30s; }
.run-ellipsis i:nth-child(3) { animation-delay: -0.17s; }

@keyframes run-ellipsis {
  0%, 34%, 100% { opacity: 0.2; }
  12%, 24%      { opacity: 1; }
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

/* 减弱动态：流光与点都退化为静态，仅保留可读的文字与省略号 */
@media (prefers-reduced-motion: reduce) {
  .run-indicator-text {
    animation: none;
    background: none;
    -webkit-text-fill-color: currentColor;
  }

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
