<template>
  <div v-if="timeWindow != null" class="trace-time-band">
    <div class="band-head">
      <div class="band-head-left">
        <span class="band-title">执行时间轴</span>
        <span class="band-span">{{ spanLabel }}</span>
      </div>
      <div class="band-legend">
        <span class="legend-item"><i class="dot dot-round" />轮次</span>
        <span class="legend-item"><i class="dot dot-tool" />工具</span>
        <span class="legend-item"><i class="dot dot-side" />旁路</span>
        <span v-if="skipped > 0" class="legend-skipped" :title="skippedHint">{{ skipped }} 项起止不可估算未画</span>
      </div>
    </div>

    <div class="band-grid">
      <div class="band-lanes-label" aria-hidden="true">
        <span>轮次</span>
        <span>工具</span>
        <span>旁路</span>
      </div>
      <div class="band-canvas">
        <svg
          class="band-svg"
          viewBox="0 0 100 56"
          preserveAspectRatio="none"
          role="img"
          aria-label="run 时间概览"
          @mouseleave="hideTip"
        >
          <!-- 泳道底轨与四分刻度线（不挂 .band-bar，不干扰色条节点计数与交互） -->
          <rect class="band-lane-bg" x="0" :y="laneYByIndex(0)" width="100" :height="LANE_H" />
          <rect class="band-lane-bg" x="0" :y="laneYByIndex(1)" width="100" :height="LANE_H" />
          <rect class="band-lane-bg" x="0" :y="laneYByIndex(2)" width="100" :height="LANE_H" />
          <line class="band-grid-line" x1="25" y1="0" x2="25" y2="56" vector-effect="non-scaling-stroke" />
          <line class="band-grid-line" x1="50" y1="0" x2="50" y2="56" vector-effect="non-scaling-stroke" />
          <line class="band-grid-line" x1="75" y1="0" x2="75" y2="56" vector-effect="non-scaling-stroke" />
          <!-- 时间刻度顶线：横轴取节点估算起止的 min/max（不用墙钟，墙钟是跨度不是右端点） -->
          <line class="band-axis" x1="0" y1="0.5" x2="100" y2="0.5" vector-effect="non-scaling-stroke" />
          <template v-for="node in drawable" :key="node.key">
            <rect
              v-for="(seg, idx) in geometryOf(node)"
              :key="`${node.key}-${idx}`"
              class="band-bar"
              :class="[`bar-${node.kind}`, `bar-${node.status}`, { 'bar-decode': seg.part === 'decode', 'bar-active': isActive(node) }]"
              :x="seg.x"
              :y="laneY(node)"
              :width="Math.max(seg.width, 0.5)"
              :height="LANE_H"
              @mouseenter="showTip(node, $event)"
              @click="emit('locate', node.key)"
            />
          </template>
        </svg>
        <div class="band-ruler" aria-hidden="true">
          <span>0ms</span>
          <span>{{ midSpanLabel }}</span>
          <span>{{ spanLabel }}</span>
        </div>
        <!-- 自绘 tooltip：SVG 内定位文字会被 preserveAspectRatio 拉伸，用像素容器更可控 -->
        <div v-if="tip != null" class="band-tip" :style="tipStyle">
          <div class="tip-title">
            <i class="tip-dot" :class="[`dot-${tip.node.kind}`, `dot-status-${tip.node.status}`]" />
            <span>{{ tip.node.label }}</span>
          </div>
          <div class="tip-rows">
            <div class="tip-row"><span class="tip-key">起 估算</span><span class="tip-val">{{ tip.start }}</span></div>
            <div class="tip-row"><span class="tip-key">止 估算</span><span class="tip-val">{{ tip.end }}</span></div>
            <div class="tip-row"><span class="tip-key">耗时</span><span class="tip-val tip-strong">{{ tip.duration }}</span></div>
            <div v-if="tip.decode" class="tip-row"><span class="tip-key">首字</span><span class="tip-val">{{ tip.decode }}</span></div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue'
import type { RunTrace } from '../../types/trace'
import { runTimeNodes, runTimeWindow, timeBandGeometry, TIME_BAND_LANES, type TimeBandNode } from '../../utils/trace-display'

/**
 * run 内时间概览条带（技术方案 2026-10-22-run-trace-deep-dive §5.5）。
 *
 * 轮次 / 工具 / 旁路各一条泳道，起点 startedAtMs、宽度 durationMs；助手轮次分
 * 「首字 / 解码」两段。同一泳道内并行色条自然重叠——executeToolCalls 是 Promise.all，
 * 重叠即表达并行，不做堆叠避让（堆叠会让「谁在等谁」读不出来）。
 * 起止不可估算的节点不画色条（估算口径对用户可见：tooltip 与图例都标注）。
 */

const props = defineProps<{
  run: RunTrace
  /** 当前定位到的节点（`${runId}|${key}`）：只有同 run 的色条才高亮 */
  activeRunKey?: string | null
}>()

const emit = defineEmits<{
  locate: [key: string]
}>()

const LANE_H = 12
const LANE_GAP = 6
const AXIS_H = 4

const nodes = computed(() => runTimeNodes(props.run))
const timeWindow = computed(() => runTimeWindow(nodes.value))
const drawable = computed(() => nodes.value.filter((n) => n.startedAtMs != null && n.durationMs != null))
const skipped = computed(() => nodes.value.length - drawable.value.length)
const skippedHint = '这些行的 created_at 或 duration_ms 缺失：历史行 / 未回填行为空，按「不猜」口径不投影。'

const spanMs = computed(() => {
  if (timeWindow.value == null) return 0
  return Math.max(0, timeWindow.value.endMs - timeWindow.value.startMs)
})

const spanLabel = computed(() => fmtMs(spanMs.value))
const midSpanLabel = computed(() => fmtMs(spanMs.value / 2))

function geometryOf(node: TimeBandNode) {
  if (timeWindow.value == null) return []
  const geo = timeBandGeometry(node, timeWindow.value, 100)
  if (geo == null) return []
  return geo.segments ?? [{ x: geo.x, width: geo.width, part: 'ttft' as const }]
}

function laneYByIndex(index: number): number {
  return AXIS_H + index * (LANE_H + LANE_GAP)
}

function laneY(node: TimeBandNode): number {
  return laneYByIndex(TIME_BAND_LANES[node.kind])
}

/** 高亮判定：activeRunKey 形如 `${runId}|${key}`，只点亮本 run 的那一条。
 *  不带 runId 的话，多个 run 同时展开时同名色条会一起高亮，用户看不出点的是哪个 run。 */
function isActive(node: TimeBandNode): boolean {
  if (props.activeRunKey == null) return false
  const sep = props.activeRunKey.indexOf('|')
  if (sep <= 0) return false
  const runId = props.activeRunKey.slice(0, sep)
  const key = props.activeRunKey.slice(sep + 1)
  return runId === String(props.run.runId) && key === node.key
}

interface Tip {
  node: TimeBandNode
  start: string
  end: string
  duration: string
  decode: string | null
  left: number
}

const tip = ref<Tip | null>(null)
let tipTimer: number | null = null

function fmtClock(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`
}

function fmtMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
}

function showTip(node: TimeBandNode, event: MouseEvent) {
  if (tipTimer != null) window.clearTimeout(tipTimer)
  // 立即撤下上一个节点的 tooltip：色条 rect 之间移动不触发 svg 的 mouseleave，
  // 不清 tip.value 的话旧内容会继续显示到新定时器触发（内容与鼠标所在色条不符）。
  tip.value = null
  // 事件派发一结束 currentTarget 就被规范重置为 null，宿主元素与坐标必须在同步期取，
  // 不能留到 setTimeout 回调里读（异步读会抛 TypeError，tooltip 全程不显示）。
  const host = (event.currentTarget as SVGElement | null)?.ownerSVGElement?.parentElement ?? null
  const clientX = event.clientX
  // 300ms 延迟：色条密集时鼠标划过不弹一串 tooltip（与面板 el-tooltip 的 show-after 习惯一致）
  tipTimer = window.setTimeout(() => {
    if (node.startedAtMs == null || node.durationMs == null) return
    const rect = host?.getBoundingClientRect()
    tip.value = {
      node,
      start: fmtClock(node.startedAtMs),
      end: fmtClock(node.startedAtMs + node.durationMs),
      duration: fmtMs(node.durationMs),
      decode: node.firstTokenMs != null && node.firstTokenMs > 0 && node.firstTokenMs < node.durationMs
        ? fmtMs(node.firstTokenMs)
        : null,
      left: rect != null ? Math.min(Math.max(clientX - rect.left + 10, 4), Math.max(rect.width - 210, 4)) : 4,
    }
  }, 300)
}

function hideTip() {
  if (tipTimer != null) window.clearTimeout(tipTimer)
  tipTimer = null
  tip.value = null
}

const tipStyle = computed(() => ({ left: `${tip.value?.left ?? 0}px` }))

// 组件卸载（run 被收起 / 切会话）时撤掉未触发的 tooltip 定时器，
// 否则回调会在组件销毁后写入已废弃的 ref（L-1）。
onUnmounted(() => {
  if (tipTimer != null) window.clearTimeout(tipTimer)
  tipTimer = null
  tip.value = null
})
</script>

<style scoped>
.trace-time-band {
  position: relative;
  margin-bottom: 10px;
  padding: 10px 12px 8px;
  border: 1px solid var(--panel-line);
  border-radius: 8px;
  background: var(--panel-surface);
}

.band-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}

.band-head-left {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.band-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--panel-ink-2);
}

.band-span {
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--panel-bg);
  color: var(--panel-muted);
}

.band-legend {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 11px;
  color: var(--panel-muted);
  flex-wrap: wrap;
}

.legend-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.dot {
  width: 7px;
  height: 7px;
  border-radius: 2px;
  display: inline-block;
}

.dot-round {
  background: var(--aw-primary);
}

.dot-tool {
  background: var(--ft-code);
}

.dot-side {
  background: var(--panel-violet);
}

.legend-skipped {
  font-size: 10.5px;
  color: var(--panel-muted-light);
  cursor: help;
}

.band-grid {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.band-lanes-label {
  width: 30px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  padding-top: 3px;
  gap: 6px;
  font-size: 10.5px;
  line-height: 12px;
  color: var(--panel-muted-light);
  text-align: right;
  user-select: none;
}

.band-canvas {
  position: relative;
  flex: 1;
  min-width: 0;
}

.band-svg {
  display: block;
  width: 100%;
  height: 56px;
  border-radius: 4px;
  overflow: visible;
}

.band-lane-bg {
  fill: var(--panel-surface-subtle);
}

.band-grid-line {
  stroke: var(--panel-line);
  stroke-width: 1;
  stroke-dasharray: 2 2;
  opacity: 0.7;
}

.band-axis {
  stroke: var(--panel-line);
  stroke-width: 1;
}

/* 色条基色：轮次主色、工具青绿、旁路紫罗兰；深浅两段区分首字与解码 */
.band-bar {
  cursor: pointer;
  transition: opacity 0.14s, filter 0.14s;
}

.band-bar:hover {
  filter: brightness(1.08);
}

.band-bar.bar-round {
  fill: var(--aw-primary);
}

.band-bar.bar-tool {
  fill: var(--ft-code);
}

.band-bar.bar-side {
  fill: var(--panel-violet);
}

.band-bar.bar-error {
  fill: var(--aw-danger);
}

.band-bar.bar-interrupted {
  fill: var(--aw-warning);
}

/* 解码段同色 45% 透明：与首字段连续，一眼看出「等首字 vs 流式解码」 */
.band-bar.bar-decode {
  opacity: 0.45;
}

/* 当前定位节点：高对比描边把色条从泳道里拎出来 */
.band-bar.bar-active {
  stroke: var(--panel-ink);
  stroke-width: 1.5;
  vector-effect: non-scaling-stroke;
}

.band-ruler {
  display: flex;
  justify-content: space-between;
  margin-top: 3px;
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 10px;
  color: var(--panel-muted-light);
  user-select: none;
}

.band-tip {
  position: absolute;
  top: 60px;
  z-index: 8;
  min-width: 184px;
  max-width: 260px;
  padding: 8px 10px;
  border: 1px solid var(--panel-line-strong);
  border-radius: 8px;
  background: var(--panel-surface);
  box-shadow: var(--aw-shadow-menu);
  font-size: 11px;
  color: var(--panel-ink-2);
  pointer-events: none;
}

.tip-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  color: var(--panel-ink);
  padding-bottom: 6px;
  margin-bottom: 6px;
  border-bottom: 1px solid var(--panel-line);
  word-break: break-all;
}

.tip-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}

.tip-dot.dot-status-error {
  background: var(--aw-danger);
}

.tip-dot.dot-status-interrupted {
  background: var(--aw-warning);
}

.tip-rows {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.tip-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  white-space: nowrap;
}

.tip-key {
  color: var(--panel-muted);
}

.tip-val {
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--panel-ink);
}

.tip-val.tip-strong {
  font-weight: 600;
}
</style>
