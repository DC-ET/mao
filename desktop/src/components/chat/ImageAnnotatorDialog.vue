<template>
  <el-dialog
    :model-value="true"
    fullscreen
    append-to-body
    destroy-on-close
    :show-close="false"
    :title="`标注图片 - ${file.name}`"
    class="image-annotator-dialog"
    @update:model-value="$emit('update:visible', $event)"
    @opened="init"
  >
    <template #header>
      <div class="annotator-header">
        <span class="annotator-title">标注图片 - {{ file.name }}</span>
        <div class="annotator-toolbar" role="toolbar" aria-label="标注工具">
          <button
            v-for="def in TOOL_DEFS"
            :key="def.tool"
            type="button"
            class="annotator-tool-btn is-icon"
            :class="{ active: !cropping && tool === def.tool }"
            :aria-pressed="!cropping && tool === def.tool"
            :aria-label="def.label"
            :title="def.label"
            @click="selectTool(def.tool)"
          >
            <svg class="annotator-tool-icon" viewBox="0 0 24 24" aria-hidden="true">
              <g v-if="def.tool === 'pen'" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                <path d="M4 20.5l4.4-1.2L19.2 8.5a2 2 0 0 0 0-2.8l-1.4-1.4a2 2 0 0 0-2.8 0L4.2 15.1 4 20.5z" />
                <path d="M13.2 5.6l5.2 5.2" />
              </g>
              <g v-else-if="def.tool === 'rect'" fill="none" stroke="currentColor" stroke-width="1.7">
                <rect x="4.5" y="6.5" width="15" height="11" rx="1.5" />
              </g>
              <g v-else-if="def.tool === 'arrow'" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                <path d="M5 19L19 5" />
                <path d="M10 5h9v9" />
              </g>
              <g v-else-if="def.tool === 'text'" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
                <path d="M5 6h14" />
                <path d="M12 6v13" />
              </g>
              <g v-else fill="currentColor">
                <rect x="4" y="4" width="6.5" height="6.5" rx="1" />
                <rect x="13.5" y="4" width="6.5" height="6.5" rx="1" opacity="0.35" />
                <rect x="4" y="13.5" width="6.5" height="6.5" rx="1" opacity="0.35" />
                <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1" />
              </g>
            </svg>
          </button>
          <button
            type="button"
            class="annotator-tool-btn is-icon"
            :class="{ active: cropping }"
            :aria-pressed="cropping"
            aria-label="裁剪"
            title="裁剪"
            @click="toggleCrop"
          >
            <svg class="annotator-tool-icon" viewBox="0 0 24 24" aria-hidden="true">
              <g fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                <path d="M6.5 3v14.5H21" />
                <path d="M3 6.5h14.5V21" />
              </g>
            </svg>
          </button>
          <button
            type="button"
            class="annotator-tool-btn"
            :aria-label="`撤销（剩 ${ops.length} 步）`"
            :title="`撤销（剩 ${ops.length} 步）`"
            :disabled="ops.length === 0"
            @click="undo"
          >撤销</button>
          <template v-if="cropping">
            <button
              type="button"
              class="annotator-tool-btn is-primary"
              :disabled="cropApplyDisabled"
              @click="applyCrop"
            >应用裁剪</button>
            <button type="button" class="annotator-tool-btn" @click="cancelCrop">取消裁剪</button>
          </template>
        </div>
      </div>
    </template>

    <div ref="viewportEl" class="annotator-viewport">
      <div class="annotator-stack" :style="stackStyle">
        <canvas ref="baseCanvas" :width="size.width" :height="size.height" class="annotator-base"></canvas>
        <canvas
          ref="drawCanvas"
          :width="size.width"
          :height="size.height"
          class="annotator-draw"
          @pointerdown="onPointerDown"
          @pointermove="onPointerMove"
          @pointerup="onPointerUp"
          @pointercancel="onPointerUp"
        />
        <input
          ref="textInputEl"
          v-model="textValue"
          class="annotator-text-input"
          :class="{ 'is-open': !!textDraft }"
          :style="textInputStyle"
          aria-label="标注文字"
          :aria-hidden="textDraft ? undefined : true"
          :tabindex="textDraft ? 0 : -1"
          placeholder="输入文字"
          enterkeyhint="done"
          autocomplete="off"
          @pointerdown.stop
          @keydown.enter.stop.prevent="commitText"
          @keydown.esc.stop.prevent="cancelText"
          @blur="onTextBlur"
        />
        <div
          v-if="cropping && cropDraft"
          class="annotator-crop-overlay"
          @pointerdown="onCropPointerDown"
          @pointermove="onCropPointerMove"
          @pointerup="onCropPointerUp"
          @pointercancel="onCropPointerUp"
        >
          <div class="annotator-crop-box" :style="cropBoxStyle">
            <span
              v-for="h in CROP_HANDLES"
              :key="h"
              class="annotator-crop-handle"
              :class="`is-${h}`"
              :data-handle="h"
            ></span>
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <div class="annotator-footer">
        <span class="annotator-hint">{{ cropping ? '拖动裁剪框或边角调整范围，点「应用裁剪」生效' : '标注只影响本次发送的图片副本，原图保留可再次标注' }}</span>
        <div class="annotator-actions">
          <el-button :disabled="exporting" @click="$emit('update:visible', false)">取消</el-button>
          <el-button type="primary" :loading="exporting" @click="confirmExport">确认标注</el-button>
        </div>
      </div>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref } from 'vue'
import { ElMessage } from 'element-plus'
import {
  ANNOTATE_COLOR,
  ANNOTATE_LINE_WIDTH,
  CROP_MIN_SIZE,
  adjustCropDraft,
  annotateBrushRadius,
  annotateLineWidth,
  annotateTextFontSize,
  applyMosaic,
  canvasPointFromClient,
  clampCropRect,
  cropRectFromOps,
  drawOp,
  fitDisplaySize,
  fitImageSize,
  type AnnotateOp,
  type AnnotateTool,
  type CropHandle,
  type CropRect,
} from '../../utils/image-annotate'

const props = defineProps<{ file: File }>()
// update:visible(false) = 关闭（父级 v-if 摘除）；confirm(file) = 用标注产物替换待发附件
const emit = defineEmits<{
  confirm: [file: File]
  'update:visible': [value: boolean]
}>()

const TOOL_DEFS: Array<{ tool: AnnotateTool; label: string }> = [
  { tool: 'pen', label: '画笔' },
  { tool: 'rect', label: '矩形' },
  { tool: 'arrow', label: '箭头' },
  { tool: 'text', label: '文字' },
  { tool: 'mosaic', label: '马赛克' },
]
const CROP_HANDLES: CropHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

const tool = ref<AnnotateTool>('pen')
const ops = ref<AnnotateOp[]>([])
/** 源位图尺寸（fitImageSize 后），裁剪坐标的参照系。 */
const sourceSize = ref({ width: 0, height: 0 })
/** 当前可见区域（源位图坐标）。 */
const crop = ref<CropRect>({ x: 0, y: 0, width: 0, height: 0 })
/** 当前视图位图尺寸（= crop 的宽高）。 */
const size = computed(() => ({ width: crop.value.width, height: crop.value.height }))
/** CSS 显示盒子。位图保持原图分辨率，屏幕上整图缩进视口。 */
const display = ref({ width: 0, height: 0 })
const viewportEl = ref<HTMLElement>()
const baseCanvas = ref<HTMLCanvasElement>()
const drawCanvas = ref<HTMLCanvasElement>()
const textDraft = ref<{ x: number; y: number } | null>(null)
const textValue = ref('')
const textInputEl = ref<HTMLInputElement>()
const exporting = ref(false)
// 裁剪模式：覆盖在画布上的选区（当前视图位图坐标）
const cropping = ref(false)
const cropDraft = ref<CropRect | null>(null)
// 落点这一下的 mousedown 会把焦点抢回对话框，空输入随 blur 被清掉，看起来像点了没反应。这段手势内忽略 blur。
let suppressTextBlur = false
let textBlurRestore = false
let resizeObserver: ResizeObserver | null = null
let imageUrl: string | null = null
// 源位图（完整、只读）：裁剪只是换一个可见区域，标注坐标始终落在源位图上
let sourceCanvasEl: HTMLCanvasElement | null = null
let sourceCtx: CanvasRenderingContext2D | null = null
// 在途笔画：pen/mosaic 累积 points，rect/arrow 记起止；pointerup 落栈
let drawing: { points?: Array<{ x: number; y: number }>; x0?: number; y0?: number; x1?: number; y1?: number; stamped?: number } | null = null
let cropGesture: {
  mode: 'move' | 'resize' | 'new'
  handle?: CropHandle
  start: { x: number; y: number }
  startDraft: CropRect
  bounds: { width: number; height: number }
} | null = null
// 已提交 ops 的离屏快照（commit/undo/切工具时重建）：preview 每帧只叠在途 op，成本 O(1)
let committed: HTMLCanvasElement | null = null
let committedCtx: CanvasRenderingContext2D | null = null
let previewScheduled = false

/** 当前显示缩放下的位图线宽：长图在手机上缩小显示时仍保持可见粗细。 */
function currentLineWidth(): number {
  return annotateLineWidth(size.value.width, display.value.width)
}

function currentBrushRadius(): number {
  return annotateBrushRadius(size.value.width, display.value.width)
}

const stackStyle = computed(() => ({ width: `${display.value.width}px`, height: `${display.value.height}px` }))
const textInputStyle = computed(() => {
  const draft = textDraft.value
  if (!draft || size.value.width <= 0 || display.value.width <= 0) return {}
  const sx = display.value.width / size.value.width
  const sy = display.value.height / size.value.height
  const left = (draft.x - crop.value.x) * sx
  const bitmapFont = annotateTextFontSize(size.value.width, display.value.width)
  return {
    left: `${left}px`,
    top: `${(draft.y - crop.value.y) * sy}px`,
    maxWidth: `${Math.max(64, display.value.width - left)}px`,
    fontSize: `${Math.max(16, bitmapFont * sx)}px`,
    color: ANNOTATE_COLOR,
  }
})
const cropBoxStyle = computed(() => {
  const draft = cropDraft.value
  if (!draft || size.value.width <= 0 || display.value.width <= 0) return {}
  const sx = display.value.width / size.value.width
  const sy = display.value.height / size.value.height
  return {
    left: `${draft.x * sx}px`,
    top: `${draft.y * sy}px`,
    width: `${draft.width * sx}px`,
    height: `${draft.height * sy}px`,
  }
})
const cropApplyDisabled = computed(() => {
  const draft = cropDraft.value
  return !draft || isFullViewDraft(draft)
})

/** 视口内容盒（去掉 padding），供整图适配。对话框动画未结束时可能是 0。 */
function viewportAvail(): { width: number; height: number } | null {
  const vp = viewportEl.value
  if (!vp) return null
  const style = getComputedStyle(vp)
  const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)
  const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0)
  return { width: vp.clientWidth - padX, height: vp.clientHeight - padY }
}

function updateDisplaySize() {
  const box = viewportAvail()
  if (!box || size.value.width <= 0 || size.value.height <= 0) return
  if (box.width < 2 || box.height < 2) return
  const next = fitDisplaySize(size.value.width, size.value.height, box.width, box.height)
  if (next.width === display.value.width && next.height === display.value.height) return
  display.value = next
}

function bindViewportObserver() {
  resizeObserver?.disconnect()
  const vp = viewportEl.value
  if (!vp || typeof ResizeObserver === 'undefined') return
  resizeObserver = new ResizeObserver(() => updateDisplaySize())
  resizeObserver.observe(vp)
}

const drawCtx = () => drawCanvas.value?.getContext('2d') ?? null

function fullCrop(): CropRect {
  return { x: 0, y: 0, width: sourceSize.value.width, height: sourceSize.value.height }
}

function isFullViewDraft(draft: CropRect): boolean {
  return draft.x === 0 && draft.y === 0 && draft.width === size.value.width && draft.height === size.value.height
}

/** 把源位图按当前裁剪区域绘入可见底层画布。 */
function renderBase() {
  const bc = baseCanvas.value?.getContext('2d')
  if (!bc || !sourceCanvasEl) return
  const c = crop.value
  bc.clearRect(0, 0, bc.canvas.width, bc.canvas.height)
  bc.drawImage(sourceCanvasEl, c.x, c.y, c.width, c.height, 0, 0, c.width, c.height)
}

/** 加载原图绘入只读源画布（>4096 边等比缩放）；blob 同源无 taint，绘制完成即回收 objectURL。 */
async function init() {
  imageUrl = URL.createObjectURL(props.file)
  const img = new Image()
  try {
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve()
      img.onerror = () => reject(new Error('图片加载失败'))
      img.src = imageUrl!
    })
  } catch (e) {
    ElMessage.error((e as Error).message || '图片加载失败')
    emit('update:visible', false)
    return
  }
  const fitted = fitImageSize(img.naturalWidth, img.naturalHeight)
  sourceSize.value = fitted
  const sc = document.createElement('canvas')
  sc.width = fitted.width
  sc.height = fitted.height
  sourceCtx = sc.getContext('2d')
  sourceCtx?.drawImage(img, 0, 0, fitted.width, fitted.height)
  sourceCanvasEl = sc
  crop.value = fullCrop()
  ops.value = []
  cropping.value = false
  cropDraft.value = null
  cropGesture = null
  bindViewportObserver()
  await nextTick()
  updateDisplaySize()
  // 首帧页眉/页脚换行后视口会变矮，再量一次，避免底栏被挤出屏幕
  requestAnimationFrame(() => updateDisplaySize())
  renderBase()
  committed = document.createElement('canvas')
  committed.width = size.value.width
  committed.height = size.value.height
  committedCtx = committed.getContext('2d')
  URL.revokeObjectURL(imageUrl!)
  imageUrl = null
}

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
  if (imageUrl) URL.revokeObjectURL(imageUrl)
})

function selectTool(next: AnnotateTool) {
  if (cropping.value) cancelCrop()
  tool.value = next
  // 切工具丢弃在途笔画（半截矩形/箭头没有意义）
  drawing = null
  rebuildCommitted()
  preview()
}

function undo() {
  if (ops.value.length === 0) return
  if (cropping.value) cancelCrop()
  const popped = ops.value.pop()
  if (popped?.tool === 'crop') {
    crop.value = cropRectFromOps(ops.value, fullCrop())
    void syncViewAfterCrop()
    return
  }
  rebuildCommitted()
  preview()
}

/** 已提交 ops 重放进离屏快照（马赛克只读源位图、逐点幂等，重放确定性由单测锁定）。 */
function rebuildCommitted() {
  if (!committed || !committedCtx || !sourceCtx) return
  const w = size.value.width
  const h = size.value.height
  if (committed.width !== w || committed.height !== h) {
    committed.width = w
    committed.height = h
  }
  committedCtx.setTransform(1, 0, 0, 1, 0, 0)
  committedCtx.clearRect(0, 0, w, h)
  // 标注坐标是源位图坐标，按当前裁剪区域平移后落到视图画布上
  committedCtx.setTransform(1, 0, 0, 1, -crop.value.x, -crop.value.y)
  for (const op of ops.value) {
    if (op.tool === 'crop') continue
    if (op.tool === 'mosaic') applyMosaic(sourceCtx, committedCtx, op)
    else drawOp(committedCtx, op)
  }
  committedCtx.setTransform(1, 0, 0, 1, 0, 0)
}

/** 裁剪区域变化后同步尺寸、底图、标注快照与显示层。 */
async function syncViewAfterCrop() {
  updateDisplaySize()
  await nextTick()
  renderBase()
  rebuildCommitted()
  preview()
}

function toggleCrop() {
  if (exporting.value || size.value.width <= 0) return
  if (cropping.value) {
    cancelCrop()
    return
  }
  commitText()
  drawing = null
  cropping.value = true
  cropDraft.value = { x: 0, y: 0, width: size.value.width, height: size.value.height }
  rebuildCommitted()
  preview()
}

function cancelCrop() {
  cropping.value = false
  cropDraft.value = null
  cropGesture = null
}

async function applyCrop() {
  const draft = cropDraft.value
  if (!draft) return
  if (draft.width < 1 || draft.height < 1) {
    cancelCrop()
    return
  }
  const cur = crop.value
  const next = clampCropRect(
    { x: cur.x + draft.x, y: cur.y + draft.y, width: draft.width, height: draft.height },
    cur,
  )
  if (next.x === cur.x && next.y === cur.y && next.width === cur.width && next.height === cur.height) {
    cancelCrop()
    return
  }
  ops.value.push({ tool: 'crop', crop: next, color: ANNOTATE_COLOR, width: ANNOTATE_LINE_WIDTH })
  crop.value = next
  cancelCrop()
  await syncViewAfterCrop()
}

function canvasPoint(e: PointerEvent): { x: number; y: number } {
  const canvas = drawCanvas.value!
  const rect = canvas.getBoundingClientRect()
  const p = canvasPointFromClient(e.clientX, e.clientY, rect, { width: canvas.width, height: canvas.height })
  return { x: p.x + crop.value.x, y: p.y + crop.value.y }
}

/** 指针坐标换算成当前视图位图坐标（裁剪选区用，允许贴到右/下边缘）。 */
function viewPoint(e: PointerEvent): { x: number; y: number } {
  const canvas = drawCanvas.value
  if (!canvas) return { x: 0, y: 0 }
  const rect = canvas.getBoundingClientRect()
  const sx = rect.width > 0 ? canvas.width / rect.width : 1
  const sy = rect.height > 0 ? canvas.height / rect.height : 1
  return {
    x: Math.min(size.value.width, Math.max(0, Math.round((e.clientX - rect.left) * sx))),
    y: Math.min(size.value.height, Math.max(0, Math.round((e.clientY - rect.top) * sy))),
  }
}

function onCropPointerDown(e: PointerEvent) {
  if (exporting.value) return
  const draft = cropDraft.value
  if (!draft) return
  e.preventDefault()
  const p = viewPoint(e)
  const handle = (e.target as HTMLElement | null)?.dataset?.handle as CropHandle | undefined
  const bounds = { width: size.value.width, height: size.value.height }
  let mode: 'move' | 'resize' | 'new'
  if (handle) mode = 'resize'
  else if (
    !isFullViewDraft(draft)
    && p.x >= draft.x && p.x <= draft.x + draft.width
    && p.y >= draft.y && p.y <= draft.y + draft.height
  ) mode = 'move'
  else mode = 'new'
  cropGesture = { mode, handle, start: p, startDraft: { ...draft }, bounds }
  if (mode === 'new') cropDraft.value = { x: p.x, y: p.y, width: 0, height: 0 }
  ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
}

function onCropPointerMove(e: PointerEvent) {
  const g = cropGesture
  if (!g) return
  const p = viewPoint(e)
  if (g.mode === 'new') {
    cropDraft.value = {
      x: Math.min(g.start.x, p.x),
      y: Math.min(g.start.y, p.y),
      width: Math.abs(p.x - g.start.x),
      height: Math.abs(p.y - g.start.y),
    }
    return
  }
  const dx = p.x - g.start.x
  const dy = p.y - g.start.y
  cropDraft.value = g.mode === 'move'
    ? adjustCropDraft(g.startDraft, 'move', dx, dy, g.bounds)
    : adjustCropDraft(g.startDraft, g.handle!, dx, dy, g.bounds)
}

function onCropPointerUp() {
  const g = cropGesture
  if (!g) return
  cropGesture = null
  if (g.mode !== 'new') return
  const draft = cropDraft.value
  const minW = Math.min(CROP_MIN_SIZE, g.bounds.width)
  const minH = Math.min(CROP_MIN_SIZE, g.bounds.height)
  if (!draft || draft.width < minW || draft.height < minH) {
    cropDraft.value = g.startDraft
  }
}

function onPointerDown(e: PointerEvent) {
  if (exporting.value || cropping.value) return
  const p = canvasPoint(e)
  if (tool.value === 'text') {
    // 输入框常驻 DOM，才能在这次点击里同步 focus（手机要靠用户手势唤起键盘）。
    // preventDefault 取消紧随的 mousedown，否则对话框会抢走焦点，空输入被 blur 立刻关掉。
    e.preventDefault()
    openTextDraft(p)
    return
  }
  ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
  if (tool.value === 'pen' || tool.value === 'mosaic') {
    drawing = { points: [p] }
  } else {
    drawing = { x0: p.x, y0: p.y, x1: p.x, y1: p.y }
  }
}

function onPointerMove(e: PointerEvent) {
  if (!drawing) return
  const p = canvasPoint(e)
  if (drawing.points) {
    drawing.points.push(p)
    if (tool.value === 'mosaic') {
      // 马赛克增量盖章（只盖新点，避免整笔逐帧重跑全部 getImageData 的 O(n²)）
      const sc = sourceCtx
      const dc = drawCtx()
      if (!sc || !dc) return
      const stamped = drawing.stamped ?? 0
      const mosaicWidth = currentLineWidth()
      const mosaicRadius = currentBrushRadius()
      dc.setTransform(1, 0, 0, 1, -crop.value.x, -crop.value.y)
      for (let i = stamped; i < drawing.points.length; i++) {
        applyMosaic(sc, dc, { tool: 'mosaic', color: ANNOTATE_COLOR, width: mosaicWidth, points: [drawing.points[i]], radius: mosaicRadius })
      }
      dc.setTransform(1, 0, 0, 1, 0, 0)
      drawing.stamped = drawing.points.length
      return
    }
  } else {
    drawing.x1 = p.x
    drawing.y1 = p.y
  }
  schedulePreview()
}

function onPointerUp() {
  if (!drawing) return
  const op = opFromDrawing()
  // 无效笔画过滤：pen 单点不成线；rect/arrow 拖拽距离过小视为误触
  const isStroke = op.points ? op.points.length >= (op.tool === 'pen' ? 2 : 1) : Math.abs((op.x1 ?? 0) - (op.x0 ?? 0)) > 2 || Math.abs((op.y1 ?? 0) - (op.y0 ?? 0)) > 2
  if (isStroke) ops.value.push(op)
  drawing = null
  rebuildCommitted()
  preview()
}

function opFromDrawing(): AnnotateOp {
  const common = { color: ANNOTATE_COLOR, width: currentLineWidth() }
  if (drawing!.points) {
    return { tool: tool.value as 'pen' | 'mosaic', points: [...drawing!.points], radius: currentBrushRadius(), ...common }
  }
  return { tool: tool.value as 'rect' | 'arrow', x0: drawing!.x0, y0: drawing!.y0, x1: drawing!.x1, y1: drawing!.y1, ...common }
}

/** preview = 离屏快照 + 在途 op（pointermove 经 rAF 合并，每帧至多一次全量重绘）。 */
function preview() {
  const dc = drawCtx()
  if (!dc || !committed) return
  dc.setTransform(1, 0, 0, 1, 0, 0)
  dc.clearRect(0, 0, dc.canvas.width, dc.canvas.height)
  dc.drawImage(committed, 0, 0)
  if (drawing) {
    const op = opFromDrawing()
    if (op.tool !== 'mosaic') {
      dc.setTransform(1, 0, 0, 1, -crop.value.x, -crop.value.y)
      drawOp(dc, op)
      dc.setTransform(1, 0, 0, 1, 0, 0)
    }
  }
}

function schedulePreview() {
  if (previewScheduled) return
  previewScheduled = true
  requestAnimationFrame(() => {
    previewScheduled = false
    preview()
  })
}

function openTextDraft(p: { x: number; y: number }) {
  const previous = textDraft.value
  const previousText = textValue.value
  if (previous && previousText.trim() !== '') {
    ops.value.push({ tool: 'text', x: previous.x, y: previous.y, text: previousText, color: ANNOTATE_COLOR, width: currentLineWidth(), fontSize: annotateTextFontSize(size.value.width, display.value.width) })
    rebuildCommitted()
    preview()
  }
  textValue.value = ''
  textDraft.value = { x: p.x, y: p.y }
  suppressTextBlur = true
  textInputEl.value?.focus()
  requestAnimationFrame(() => {
    suppressTextBlur = false
  })
}

function onTextBlur() {
  if (!suppressTextBlur) {
    commitText()
    return
  }
  if (textBlurRestore) return
  textBlurRestore = true
  const input = textInputEl.value
  queueMicrotask(() => {
    textBlurRestore = false
    if (suppressTextBlur && textDraft.value && input && document.activeElement !== input) input.focus()
  })
}

function commitText() {
  const draft = textDraft.value
  const value = textValue.value
  if (!draft) return
  textDraft.value = null
  textValue.value = ''
  textInputEl.value?.blur()
  if (value.trim() === '') return
  ops.value.push({ tool: 'text', x: draft.x, y: draft.y, text: value, color: ANNOTATE_COLOR, width: currentLineWidth(), fontSize: annotateTextFontSize(size.value.width, display.value.width) })
  rebuildCommitted()
  preview()
}

function cancelText() {
  textDraft.value = null
  textValue.value = ''
  textInputEl.value?.blur()
}

async function confirmExport() {
  if (exporting.value) return
  exporting.value = true
  try {
    // 裁剪模式下调确认：把当前选区当作裁剪结果一起导出
    if (cropping.value) await applyCrop()
    // 文字输入未落笔时先提交（避免丢字）
    commitText()
    const out = document.createElement('canvas')
    out.width = size.value.width
    out.height = size.value.height
    const octx = out.getContext('2d')!
    const c = crop.value
    octx.drawImage(sourceCanvasEl!, c.x, c.y, c.width, c.height, 0, 0, out.width, out.height)
    octx.drawImage(drawCanvas.value!, 0, 0)
    const blob = await new Promise<Blob | null>((resolve) => out.toBlob(resolve, 'image/png'))
    if (!blob) throw new Error('导出失败')
    const baseName = props.file.name.replace(/\.[^.]+$/, '')
    emit('confirm', new File([blob], `${baseName}-annotated.png`, { type: 'image/png' }))
  } catch (e) {
    ElMessage.error((e as Error).message || '标注导出失败')
  } finally {
    exporting.value = false
  }
}
</script>

<style scoped>
.annotator-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
}

.annotator-title {
  flex: 1;
  min-width: 0;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.annotator-toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  flex: none;
  max-width: 100%;
}

.annotator-tool-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--aw-hairline);
  background: var(--aw-canvas-parchment);
  color: var(--aw-ink);
  font-size: var(--aw-text-caption);
  padding: 4px 12px;
  border-radius: var(--aw-radius-sm);
  cursor: pointer;
  flex: none;
}

.annotator-tool-btn.is-icon {
  width: 32px;
  height: 32px;
  padding: 0;
}

.annotator-tool-icon {
  width: 18px;
  height: 18px;
  display: block;
}

.annotator-tool-btn:hover {
  color: var(--aw-primary);
}

.annotator-tool-btn.active {
  border-color: var(--aw-primary);
  color: var(--aw-primary);
  background: color-mix(in srgb, var(--aw-primary) 10%, var(--aw-canvas-parchment));
}

.annotator-tool-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.annotator-tool-btn.is-primary {
  border-color: var(--aw-primary);
  background: var(--aw-primary);
  color: #fff;
}

.annotator-tool-btn.is-primary:hover {
  color: #fff;
  filter: brightness(1.06);
}

.annotator-viewport {
  flex: 1 1 auto;
  min-height: 0;
  width: 100%;
  box-sizing: border-box;
  padding: 8px;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--aw-canvas);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-sm);
}

.annotator-stack {
  position: relative;
  flex: none;
}

.annotator-base,
.annotator-draw {
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
}

.annotator-draw {
  cursor: crosshair;
  touch-action: none;
}

.annotator-text-input {
  position: absolute;
  z-index: 2;
  left: 0;
  top: 0;
  box-sizing: border-box;
  min-width: 80px;
  max-width: 100%;
  font-size: 16px;
  color: #e5484d;
  background: var(--aw-surface-code);
  border: 1px dashed var(--aw-primary);
  border-radius: 4px;
  padding: 2px 4px;
  outline: none;
  opacity: 0;
  pointer-events: none;
}

.annotator-text-input.is-open {
  opacity: 1;
  pointer-events: auto;
}

.annotator-crop-overlay {
  position: absolute;
  inset: 0;
  z-index: 3;
  overflow: hidden;
  touch-action: none;
  cursor: crosshair;
}

.annotator-crop-box {
  position: absolute;
  box-sizing: border-box;
  border: 1px solid #fff;
  box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.5), inset 0 0 0 1px rgba(0, 0, 0, 0.55);
  cursor: move;
}

.annotator-crop-handle {
  position: absolute;
  box-sizing: border-box;
  width: 14px;
  height: 14px;
  background: #fff;
  border: 1px solid rgba(0, 0, 0, 0.55);
  border-radius: 2px;
}

.annotator-crop-handle.is-nw {
  left: 0;
  top: 0;
  cursor: nwse-resize;
}

.annotator-crop-handle.is-n {
  left: 50%;
  top: 0;
  transform: translateX(-50%);
  cursor: ns-resize;
}

.annotator-crop-handle.is-ne {
  right: 0;
  top: 0;
  cursor: nesw-resize;
}

.annotator-crop-handle.is-e {
  right: 0;
  top: 50%;
  transform: translateY(-50%);
  cursor: ew-resize;
}

.annotator-crop-handle.is-se {
  right: 0;
  bottom: 0;
  cursor: nwse-resize;
}

.annotator-crop-handle.is-s {
  left: 50%;
  bottom: 0;
  transform: translateX(-50%);
  cursor: ns-resize;
}

.annotator-crop-handle.is-sw {
  left: 0;
  bottom: 0;
  cursor: nesw-resize;
}

.annotator-crop-handle.is-w {
  left: 0;
  top: 50%;
  transform: translateY(-50%);
  cursor: ew-resize;
}

.annotator-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  box-sizing: border-box;
}

.annotator-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex: none;
}

.annotator-hint {
  flex: 1;
  min-width: 0;
  font-size: var(--aw-text-fine);
  color: var(--aw-ink-muted-48);
  line-height: 1.4;
  overflow-wrap: anywhere;
}

@media (max-width: 640px) {
  .annotator-header {
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
  }

  .annotator-toolbar {
    justify-content: flex-start;
  }

  .annotator-footer {
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
  }

  .annotator-hint,
  .annotator-actions {
    flex: none;
    width: 100%;
  }
}

@media (pointer: coarse) {
  .annotator-tool-btn.is-icon {
    width: 40px;
    height: 40px;
  }

  .annotator-tool-icon {
    width: 20px;
    height: 20px;
  }

  .annotator-tool-btn:not(.is-icon) {
    min-height: 40px;
  }

  .annotator-crop-handle {
    width: 22px;
    height: 22px;
  }
}
</style>

<style>
/* ElDialog teleport 到 body，壳层样式不能写在 scoped 里。 */
.el-overlay-dialog:has(.image-annotator-dialog) {
  overflow: hidden;
}

.image-annotator-dialog.el-dialog.is-fullscreen {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  width: auto;
  height: auto;
  max-height: none;
  margin: 0;
  overflow: hidden;
  box-sizing: border-box;
}

.image-annotator-dialog .el-dialog__header,
.image-annotator-dialog .el-dialog__footer {
  flex: none;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  box-sizing: border-box;
}

.image-annotator-dialog .el-dialog__body {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  width: 100%;
  max-width: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

@media (max-width: 640px) {
  .image-annotator-dialog.el-dialog.is-fullscreen {
    --el-dialog-padding-primary: 10px;
    padding: 10px;
  }
}
</style>
