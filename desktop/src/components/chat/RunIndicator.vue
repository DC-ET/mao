<template>
  <Transition name="run-indicator-collapse">
    <div v-if="visible" class="run-indicator" role="status" aria-live="polite">
      <div class="run-indicator-row" :data-tone="tone">
        <!-- 羽毛走笔：16 帧序列图，帧没加载全就退回 CSS 省略号点 -->
        <span
          v-if="featherReady"
          class="run-feather"
          aria-hidden="true"
          :style="{ backgroundImage: `url(${frameSrc(frameIndex)})` }"
        ></span>
        <span v-else class="run-ellipsis" aria-hidden="true">
          <i></i>
          <i></i>
          <i></i>
        </span>
        <span class="run-indicator-text" :title="rowText">{{ bodyText }}</span>
      </div>
    </div>
  </Transition>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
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

/** 帧数与托盘书写动画一致（tray.cjs 的 RUN_FRAME_COUNT） */
const FRAME_COUNT = 16
/** 每帧 100ms = 托盘原速 80ms 的 0.8 倍，一圈 1.6s */
const FRAME_MS = 100
/** 流光周期与羽毛一圈相同：两个运动源同周期才读得出一个节奏 */
const SHINE_PERIOD = `${(FRAME_COUNT * FRAME_MS) / 1000}s`

const rowText = computed(() => {
  const r = props.retry
  if (!r?.attempt) return props.text
  return `上游响应异常${r.statusCode ? `（HTTP ${r.statusCode}）` : ''}，正在第 ${r.attempt}/${r.maxRetries} 次重试，${r.delaySeconds} 秒后继续…`
})

/** 文案自带的「…」去掉：等待指示交给羽毛走笔，正文只留实义词 */
const bodyText = computed(() => stripTrailingEllipsis(rowText.value))

/** 色彩语义（runIndicatorTone）：灰=机器在忙，橙=重试异常 */
const tone = computed(() => runIndicatorTone(props.kind, !!props.retry?.attempt))

const framesLoaded = ref(false)
const frameIndex = ref(0)
const featherReady = computed(() => framesLoaded.value)

function frameSrc(i: number): string {
  return new URL(`${import.meta.env.BASE_URL}run-feather/f${i}.png`, window.location.href).href
}

let timer: ReturnType<typeof setInterval> | null = null
let motionQuery: MediaQueryList | null = null
let reducedMotion = false

function stopTimer() {
  if (timer === null) return
  clearInterval(timer)
  timer = null
}

function startTimer() {
  stopTimer()
  if (!framesLoaded.value || reducedMotion) return
  timer = setInterval(() => {
    frameIndex.value = (frameIndex.value + 1) % FRAME_COUNT
  }, FRAME_MS)
}

function onMotionChange(event: MediaQueryListEvent) {
  reducedMotion = event.matches
  // 减弱动态：停在第 0 帧（完整羽毛，无笔尖墨迹）
  if (reducedMotion) {
    stopTimer()
    frameIndex.value = 0
  } else if (props.visible) {
    startTimer()
  }
}

onMounted(() => {
  motionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null
  if (motionQuery) {
    reducedMotion = motionQuery.matches
    motionQuery.addEventListener?.('change', onMotionChange)
  }

  // 16 帧全部加载成功才启用羽毛；任何一帧失败都退回 CSS 省略号点，
  // 避免半套帧导致动效卡顿或闪烁。
  let ok = 0
  let failed = false
  for (let i = 0; i < FRAME_COUNT; i++) {
    const img = new Image()
    img.onload = () => {
      if (failed) return
      if (++ok === FRAME_COUNT) {
        framesLoaded.value = true
        if (props.visible) startTimer()
      }
    }
    img.onerror = () => {
      failed = true
    }
    img.src = frameSrc(i)
  }
})

onBeforeUnmount(() => {
  stopTimer()
  motionQuery?.removeEventListener?.('change', onMotionChange)
})

watch(
  () => props.visible,
  (visible) => {
    if (visible) startTimer()
    else stopTimer()
  },
)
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
  gap: 7px;
  height: 28px;
  min-width: 0;
  /* 流光两色：基色 = 常态文字色，高光 = 同色系更深（亮色）/ 更亮（暗色），
     两个 token 在两套主题下各自朝正确方向偏移，无需按主题分别声明 */
  --run-base: var(--aw-ink-muted-48);
  --run-shine: var(--aw-ink);
}

.run-indicator-row[data-tone="warn"] {
  --run-base: var(--aw-warning, #ff9f0a);
  --run-shine: #ffd08a;
}

/* 羽毛走笔：18px 显示 44px 帧（2x 素材缩到 9pt），走笔差异占画布约 27%，
   实测缩放不丢细节。帧由 JS 定时器切换（与 tray.cjs 的 setInterval 同口径）——
   CSS 变量里的 url() 经 steps() 切换不生效，已实测。 */
.run-feather {
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  background-repeat: no-repeat;
  background-position: center;
  background-size: 18px 18px;
}

/* 文字流光：高光自左向右扫过整句后从句尾流出。
   背景宽 270% → 高光中心 x/W = -0.35 + 1.7p（p 为周期进度），
   波段半宽 0.324W，周期首尾都完全离开文字（a·k = 0.38 × 2.7 = 1.03 ≥ 1），
   循环回绕无跳变。linear 时序：相位与位置严格线性，才能和羽毛同周期对齐。 */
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
  animation: run-shine v-bind(SHINE_PERIOD) linear infinite;
}

@keyframes run-shine {
  0%   { background-position: 100% 0; }
  100% { background-position: 0% 0; }
}

/* 帧未加载完（或资源缺失）时的退回方案：末尾三点依次明暗 */
.run-ellipsis {
  display: inline-flex;
  gap: 4px;
  flex-shrink: 0;
  order: 1;
}

.run-ellipsis i {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--run-base);
  animation: run-ellipsis 1.6s ease-in-out infinite;
}

/* 高光越过句尾（p = 0.794，即 1.27s）后三点依次亮起。
   要让点在「此刻之后」亮起须用负延迟把 keyframe 0% 推到 1.33s：
   delay = -(1.6 - 1.33) = -0.27s。 */
.run-ellipsis i:nth-child(1) { animation-delay: -0.27s; }
.run-ellipsis i:nth-child(2) { animation-delay: -0.17s; }
.run-ellipsis i:nth-child(3) { animation-delay: -0.07s; }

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

/* 减弱动态：流光退化为静态文字，羽毛由 JS 停在第 0 帧 */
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
