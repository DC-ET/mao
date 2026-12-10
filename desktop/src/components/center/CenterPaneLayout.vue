<template>
  <div ref="rootEl" class="center-pane-layout" :class="orientation">
    <!-- 双 Pane：视觉顺序 = panes 数组顺序（main 在前 / secondary 在后） -->
    <template v-if="panes.length >= 2">
      <section
        class="center-pane-section"
        :class="{ 'is-focused': panes[0].id === activePaneId, 'is-cross-hover': crossHover === panes[0].id }"
        :style="paneFlexStyle(ratio)"
        @pointerdown="emit('focus-pane', panes[0].id)"
        @dragover="onSectionDragover($event, panes[0].id)"
        @dragleave="onSectionDragleave($event, panes[0].id)"
        @drop="onSectionDrop($event, panes[0].id)"
      >
        <slot name="pane" :pane-id="panes[0].id" />
      </section>
      <div
        class="center-split-divider"
        role="separator"
        tabindex="0"
        :aria-orientation="orientation === 'horizontal' ? 'vertical' : 'horizontal'"
        :aria-valuenow="Math.round(ratio * 100)"
        aria-valuemin="25"
        aria-valuemax="75"
        :aria-label="orientation === 'horizontal' ? '分屏分隔条，左右拖动调整比例' : '分屏分隔条，上下拖动调整比例'"
        @pointerdown="onDividerPointerdown"
        @keydown="onDividerKeydown"
      >
        <div class="split-actions">
          <button
            type="button"
            class="split-action-btn"
            :title="orientation === 'horizontal' ? '切换为上下布局' : '切换为左右布局'"
            :aria-label="orientation === 'horizontal' ? '切换为上下布局' : '切换为左右布局'"
            @click="toggleOrientation"
          >
            <el-icon :size="12"><Rank /></el-icon>
          </button>
          <button
            type="button"
            class="split-action-btn"
            title="关闭分屏"
            aria-label="关闭分屏"
            @click="emit('close-split')"
          >
            <el-icon :size="12"><Close /></el-icon>
          </button>
        </div>
      </div>
      <section
        class="center-pane-section"
        :class="{ 'is-focused': panes[1].id === activePaneId, 'is-cross-hover': crossHover === panes[1].id }"
        :style="paneFlexStyle(1 - ratio)"
        @pointerdown="emit('focus-pane', panes[1].id)"
        @dragover="onSectionDragover($event, panes[1].id)"
        @dragleave="onSectionDragleave($event, panes[1].id)"
        @drop="onSectionDrop($event, panes[1].id)"
      >
        <slot name="pane" :pane-id="panes[1].id" />
      </section>
    </template>
    <!-- 单 Pane：内容区四边缘（约 1/3 主轴宽度/高度）落点，拖到边缘创建第二 Pane（§6.2） -->
    <template v-else>
      <section
        class="center-pane-section is-single"
        :class="{ 'is-focused': activePaneId === 'main' }"
        @pointerdown="emit('focus-pane', 'main')"
        @dragover="onEdgeDragover"
        @dragleave="onEdgeDragleave"
        @drop="onEdgeDrop"
      >
        <slot name="pane" pane-id="main" />
        <div v-if="edgeHint" class="edge-overlay" :class="edgeHint" aria-hidden="true" />
      </section>
    </template>
  </div>
</template>

<script setup lang="ts">
import { onUnmounted, ref } from 'vue'
import { Close, Rank } from '@element-plus/icons-vue'
import type { CenterPaneId, CenterSplitOrientation } from '../../types/file-browser'
import {
  TAB_REORDER_MIME,
  clearCenterTabDrag,
  edgeFromPoint,
  isValidCenterTabDrag,
  readCenterTabDrag,
  type CenterSplitEdge,
} from '../../utils/center-tab-drag'

/**
 * 边缘触发带宽（§6.2）：按容器主轴 1/3 比例触发（左右按宽度、上下按高度各自换算），
 * 拖 Tab 靠近任一边即可命中，不再用固定 28px 的窄条（用户反馈触发区过小）。
 */
const EDGE_THRESHOLD = { ratioX: 1 / 3, ratioY: 1 / 3 }
/** 分隔条键盘微调步长。 */
const RATIO_KEY_STEP = 0.05

/**
 * 分屏比例落到主轴尺寸（§5.2）：flex-basis 为 0，两个 Pane 按 grow 比例分配
 * 分隔条之外的剩余空间；左右 / 上下两种方向共用同一套 flex 写法。
 * 缺这条尺寸规则时 Pane 作为 row 布局的主轴项目会退化到内容宽度（2026-12-10 修复）。
 */
function paneFlexStyle(grow: number): Record<string, string> {
  return { flex: `${Math.round(grow * 1000) / 1000} 1 0` }
}

const props = defineProps<{
  panes: { id: CenterPaneId; tabIds: string[]; activeTabId: string }[]
  activePaneId: CenterPaneId
  orientation: CenterSplitOrientation
  ratio: number
  /** 父会话 id：drop 时校验模块级拖拽载荷归属（与 CenterTabBar 的 sessionKey 同源） */
  sessionKey?: string
  /** 分屏可用性（非 Capacitor + 非新建态 + ≥2 个不同 Tab + 无流式 + 非窄窗）：单 Pane 边缘落点的开关 */
  splitEnabled?: boolean
}>()

const emit = defineEmits<{
  'focus-pane': [paneId: CenterPaneId]
  'ratio-change': [ratio: number]
  'orientation-change': [orientation: CenterSplitOrientation]
  'close-split': []
  /** 单 Pane 边缘 drop（§6.2）：宿主调 splitPane(tabId, edge) */
  split: [payload: { tabId: string; edge: CenterSplitEdge }]
  /** 双 Pane 内容区跨 Pane drop（§6.3 落点 3）：宿主调 moveTabToPane（无锚点追加） */
  'move-to-pane': [payload: { tabId: string; fromPaneId: CenterPaneId; toPaneId: CenterPaneId }]
}>()

// ===== 双 Pane 内容区：跨 Pane 落点（目标 Pane 只有 chat 时同样接受，§6.3）=====

const crossHover = ref<CenterPaneId | null>(null)

function dragIsTabMime(e: DragEvent): boolean {
  const dt = e.dataTransfer
  return !!dt && dt.types.includes(TAB_REORDER_MIME)
}

function onSectionDragover(e: DragEvent, paneId: CenterPaneId) {
  if (!dragIsTabMime(e)) return
  // 页签 / Tab 栏范围内的 drop 由 CenterTabBar 自己的 handler 处理，内容区不接管
  if ((e.target as Element | null)?.closest?.('.center-tab-bar')) return
  const drag = readCenterTabDrag()
  if (!isValidCenterTabDrag(drag, props.sessionKey || '') || drag.sourcePaneId === paneId) return
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
  crossHover.value = paneId
}

function onSectionDragleave(e: DragEvent, paneId: CenterPaneId) {
  const next = e.relatedTarget as Node | null
  const el = e.currentTarget as HTMLElement
  if (!next || !el.contains(next)) {
    if (crossHover.value === paneId) crossHover.value = null
  }
}

function onSectionDrop(e: DragEvent, paneId: CenterPaneId) {
  if (!dragIsTabMime(e)) return
  if ((e.target as Element | null)?.closest?.('.center-tab-bar')) return
  const drag = readCenterTabDrag()
  if (!isValidCenterTabDrag(drag, props.sessionKey || '') || drag.sourcePaneId === paneId) return
  e.preventDefault()
  emit('move-to-pane', { tabId: drag.tabId, fromPaneId: drag.sourcePaneId, toPaneId: paneId })
  crossHover.value = null
  clearCenterTabDrag()
}

// ===== 单 Pane 内容区：四边缘落点 =====

const edgeHint = ref<CenterSplitEdge | null>(null)

function onEdgeDragover(e: DragEvent) {
  if (!props.splitEnabled) return
  if (!dragIsTabMime(e)) return
  if ((e.target as Element | null)?.closest?.('.center-tab-bar')) return
  const drag = readCenterTabDrag()
  if (!isValidCenterTabDrag(drag, props.sessionKey || '')) return
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
  const edge = edgeFromPoint(rect, e.clientX, e.clientY, EDGE_THRESHOLD)
  if (!edge) {
    edgeHint.value = null
    return
  }
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
  edgeHint.value = edge
}

function onEdgeDragleave(e: DragEvent) {
  const next = e.relatedTarget as Node | null
  const el = e.currentTarget as HTMLElement
  if (!next || !el.contains(next)) edgeHint.value = null
}

function onEdgeDrop(e: DragEvent) {
  if (!dragIsTabMime(e)) return
  if ((e.target as Element | null)?.closest?.('.center-tab-bar')) return
  if (!edgeHint.value) return
  const drag = readCenterTabDrag()
  if (!isValidCenterTabDrag(drag, props.sessionKey || '')) return
  e.preventDefault()
  emit('split', { tabId: drag.tabId, edge: edgeHint.value })
  edgeHint.value = null
  clearCenterTabDrag()
}

/** 拖拽在别处松手 / Esc 取消时兜底清边缘高亮与跨 Pane 高亮（防卡死）。 */
function onWindowDragEnd() {
  edgeHint.value = null
  crossHover.value = null
}
window.addEventListener('dragend', onWindowDragEnd)
onUnmounted(() => {
  window.removeEventListener('dragend', onWindowDragEnd)
  teardownDividerDrag()
})

// ===== 分隔条：pointer 拖拽（rAF 节流）+ 键盘方向键（§5.2）=====

const rootEl = ref<HTMLElement | null>(null)
let dividerDragging = false
let rafId: number | null = null
let pendingRatio: number | null = null

function onDividerPointerdown(e: PointerEvent) {
  // 分隔条上的操作按钮（方向切换 / 关闭分屏）：pointerdown 不接管——
  // setPointerCapture 会吞掉按钮后续的 click 合成事件（用户实测两个按钮点了没反应）。
  // 让事件按按钮自身的 @click 走完，直接 return。
  if ((e.target as Element | null)?.closest?.('.split-action-btn')) return
  e.preventDefault()
  const el = e.currentTarget as HTMLElement
  try { el.setPointerCapture(e.pointerId) } catch { /* 指针已释放等场景忽略 */ }
  dividerDragging = true
  document.body.style.cursor = props.orientation === 'horizontal' ? 'col-resize' : 'row-resize'
  document.body.style.userSelect = 'none'
  document.addEventListener('pointermove', onDividerPointermove)
  document.addEventListener('pointerup', onDividerPointerup)
  document.addEventListener('pointercancel', onDividerPointerup)
  window.addEventListener('blur', onDividerPointerup)
}

function computeRatioFromEvent(e: PointerEvent): number {
  const rect = rootEl.value?.getBoundingClientRect()
  if (!rect || rect.width <= 0 || rect.height <= 0) return props.ratio
  if (props.orientation === 'horizontal') return (e.clientX - rect.left) / rect.width
  return (e.clientY - rect.top) / rect.height
}

function onDividerPointermove(e: PointerEvent) {
  if (!dividerDragging) return
  pendingRatio = computeRatioFromEvent(e)
  if (rafId != null) return
  rafId = requestAnimationFrame(() => {
    rafId = null
    if (pendingRatio != null) emit('ratio-change', pendingRatio)
    pendingRatio = null
  })
}

function onDividerPointerup() {
  dividerDragging = false
  teardownDividerDrag()
}

function teardownDividerDrag() {
  if (rafId != null) {
    cancelAnimationFrame(rafId)
    rafId = null
  }
  pendingRatio = null
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
  document.removeEventListener('pointermove', onDividerPointermove)
  document.removeEventListener('pointerup', onDividerPointerup)
  document.removeEventListener('pointercancel', onDividerPointerup)
  window.removeEventListener('blur', onDividerPointerup)
}

function onDividerKeydown(e: KeyboardEvent) {
  let delta = 0
  if (props.orientation === 'horizontal') {
    if (e.key === 'ArrowLeft') delta = -RATIO_KEY_STEP
    else if (e.key === 'ArrowRight') delta = RATIO_KEY_STEP
    else return
  } else {
    if (e.key === 'ArrowUp') delta = -RATIO_KEY_STEP
    else if (e.key === 'ArrowDown') delta = RATIO_KEY_STEP
    else return
  }
  e.preventDefault()
  emit('ratio-change', props.ratio + delta)
}

function toggleOrientation() {
  emit('orientation-change', props.orientation === 'horizontal' ? 'vertical' : 'horizontal')
}
</script>

<style scoped>
.center-pane-layout {
  flex: 1;
  display: flex;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  position: relative;
}

.center-pane-layout.horizontal {
  flex-direction: row;
}

.center-pane-layout.vertical {
  flex-direction: column;
}

.center-pane-section {
  /* 单 Pane 必须吃满整个中央区域：row 布局下主轴尺寸按内容收缩会把对话列压成窄栏 */
  flex: 1 1 0;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  position: relative;
}

.center-pane-layout.horizontal > .center-pane-section {
  min-width: 0;
}

.center-pane-layout.vertical > .center-pane-section {
  min-height: 0;
}

/* 非焦点 Pane 轻微降透明？不：内容可读性优先，仅用顶栏激活态区分焦点 */

.center-split-divider {
  /* 视觉 2px 细线；可拖拽热区由 ::before 扩到 10px（2026-12-10 用户反馈 6px 视觉太粗） */
  flex: 0 0 2px;
  background: var(--panel-line);
  position: relative;
  z-index: 20;
  transition: background var(--aw-motion-fast) ease;
}

/* 透明热区：仅沿主轴外扩 4px，保证窄条上 pointer 命中依然轻松，且不遮挡 Pane 内容 */
.center-split-divider::before {
  content: '';
  position: absolute;
}

.center-split-divider:hover,
.center-split-divider:focus-visible {
  background: var(--aw-primary-line);
  outline: none;
}

.center-pane-layout.horizontal > .center-split-divider {
  cursor: col-resize;
  width: 2px;
}

/* 左右布局：热区沿横向外扩 */
.center-pane-layout.horizontal > .center-split-divider::before {
  left: -4px;
  right: -4px;
  top: 0;
  bottom: 0;
}

.center-pane-layout.vertical > .center-split-divider {
  cursor: row-resize;
  height: 2px;
}

/* 上下布局：热区沿纵向外扩 */
.center-pane-layout.vertical > .center-split-divider::before {
  top: -4px;
  bottom: -4px;
  left: 0;
  right: 0;
}

.split-actions {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  display: flex;
  flex-direction: column;
  gap: 2px;
  z-index: 40;
}

.center-pane-layout.vertical > .center-split-divider .split-actions {
  flex-direction: row;
}

.split-action-btn {
  width: 20px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--panel-line);
  border-radius: 4px;
  background: var(--panel-bg);
  color: var(--panel-muted);
  cursor: pointer;
  padding: 0;
}

.split-action-btn:hover {
  color: var(--panel-ink);
  background: var(--panel-hover);
}

/* 单 Pane 四边缘落点高亮（§6.2）：带宽随容器尺寸走（约 1/3 主轴），与 edgeFromPoint 的比例触发一致 */
.edge-overlay {
  position: absolute;
  z-index: 30;
  pointer-events: none;
  background: var(--aw-primary-soft);
}

.edge-overlay.left {
  left: 0;
  top: 0;
  bottom: 0;
  width: 33.3%;
  border-right: 2px solid var(--aw-primary-line);
}

.edge-overlay.right {
  right: 0;
  top: 0;
  bottom: 0;
  width: 33.3%;
  border-left: 2px solid var(--aw-primary-line);
}

.edge-overlay.top {
  top: 0;
  left: 0;
  right: 0;
  height: 33.3%;
  border-bottom: 2px solid var(--aw-primary-line);
}

.edge-overlay.bottom {
  bottom: 0;
  left: 0;
  right: 0;
  height: 33.3%;
  border-top: 2px solid var(--aw-primary-line);
}

/* 双 Pane：跨 Pane 悬停时的目标 Pane 高亮边框（§6.3） */
.center-pane-section.is-cross-hover {
  outline: 2px solid var(--aw-primary-line);
  outline-offset: -2px;
}
</style>
