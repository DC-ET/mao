<template>
  <Transition name="run-indicator-collapse">
    <div v-if="visible" class="run-indicator" role="status" aria-live="polite">
      <div class="run-indicator-row" :data-tone="tone">
        <!-- 羽毛走笔：16 帧横向 sprite，单图一次解码，动画只挪 background-position -->
        <span
          v-if="spriteReady"
          class="run-feather"
          aria-hidden="true"
          :style="{ backgroundImage: `url(${spriteSrc})` }"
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
import { computed, onMounted, ref } from 'vue'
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

/** 走笔 16 帧 × 100ms = 1.6s，帧数与托盘书写动画一致（tray.cjs 的 RUN_FRAME_COUNT） */
const WALK_PERIOD = '1.6s'
/** 流光周期与羽毛一圈相同：两个运动源同周期才读得出一个节奏 */
const SHINE_PERIOD = WALK_PERIOD

const rowText = computed(() => {
  const r = props.retry
  if (!r?.attempt) return props.text
  return `上游响应异常${r.statusCode ? `（HTTP ${r.statusCode}）` : ''}，正在第 ${r.attempt}/${r.maxRetries} 次重试，${r.delaySeconds} 秒后继续…`
})

/** 文案自带的「…」去掉：等待指示交给羽毛走笔，正文只留实义词 */
const bodyText = computed(() => stripTrailingEllipsis(rowText.value))

/** 色彩语义（runIndicatorTone）：灰=机器在忙，橙=重试异常 */
const tone = computed(() => runIndicatorTone(props.kind, !!props.retry?.attempt))

/**
 * 16 帧横向拼成一张 sprite，只加载、解码一次；播放交给 CSS `steps()` 挪
 * `background-position`。此前逐帧 `background-image` 换图在安卓 WebView 上会
 * 因每帧重新解码/重传纹理而周期性闪白（瞬时透出页面底色），sprite 单纹理无此问题。
 */
const spriteSrc = new URL(`${import.meta.env.BASE_URL}run-feather/sprite.png`, window.location.href).href
const spriteReady = ref(false)

onMounted(() => {
  // 单图加载失败时保持退回点，不出现半套帧
  const img = new Image()
  img.onload = () => {
    spriteReady.value = true
  }
  img.src = spriteSrc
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
   实测缩放不丢细节。sprite 横排 16 帧（整体 288px 宽），
   steps(16) 每 100ms 前移一格；只动 background-position，不再逐帧换图。 */
.run-feather {
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  background-repeat: no-repeat;
  background-position: 0 0;
  /* 288px = 16 帧 × 18px：整张 sprite 缩到 16 格宽，单帧仍是 18×18 */
  background-size: 288px 18px;
  animation: run-feather-walk v-bind(WALK_PERIOD) steps(16) infinite;
}

@keyframes run-feather-walk {
  from { background-position: 0 0; }
  to   { background-position: -288px 0; }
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

/* 减弱动态：流光退化为静态文字，羽毛停在精灵图第 0 格 */
@media (prefers-reduced-motion: reduce) {
  .run-feather {
    animation: none;
    background-position: 0 0;
  }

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
