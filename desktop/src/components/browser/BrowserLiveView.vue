<template>
  <div class="browser-live" :class="[`variant-${variant}`, { draggable: variant === 'pip' }]">
    <header class="live-header">
      <span v-if="variant === 'pip'" class="drag-spacer" aria-hidden="true"></span>
      <span class="live-title" :title="state?.pageUrl || ''">{{ title }}</span>
      <span v-if="viewMode === 'live' && state?.cliSession && state.cliSession !== 'default'" class="cli-chip">{{ state.cliSession }}</span>
      <!-- 「Agent 执行中」徽标（决策记录：做，非阻断纯提示）：Agent 的命令可能与用户输入交织 -->
      <span v-if="viewMode === 'live' && agentRunning" class="agent-badge" title="Agent 的命令可能与你的输入交织">Agent 执行中</span>
      <span class="header-actions" :class="{ 'no-drag': variant === 'pip' }">
        <el-tooltip
          v-if="variant === 'tab' && viewMode === 'live' && state?.isLive"
          :content="collabTooltip"
          placement="bottom"
          :show-after="150"
        >
          <!-- 外层 span：禁用按钮不触发鼠标事件，tooltip 挂在包裹层才能展示升级提示 -->
          <span class="icon-btn-wrap">
            <button
              class="icon-btn"
              :class="{ 'collab-on': collabActive }"
              type="button"
              :aria-label="collabActive ? '退出协作操作' : '开启协作操作'"
              :disabled="!canCollab || inputUnsupportedSession"
              @click="toggleCollab"
            >
              <el-icon><Pointer /></el-icon>
            </button>
          </span>
        </el-tooltip>
        <el-popconfirm
          v-if="viewMode === 'live' && state?.isLive"
          title="停止浏览器？Agent 后续的浏览器操作将失败。"
          confirm-button-text="停止"
          cancel-button-text="取消"
          width="240"
          @confirm="onStop"
        >
          <template #reference>
            <!-- 图标按钮统一用 el-tooltip（:show-after 快速出现）；原生 title 提示延迟数秒 -->
            <el-tooltip content="停止浏览器" placement="bottom" :show-after="150">
              <button class="icon-btn" type="button" aria-label="停止浏览器">
                <el-icon><VideoPause /></el-icon>
              </button>
            </el-tooltip>
          </template>
        </el-popconfirm>
        <el-tooltip
          v-if="variant === 'tab' && isElectron && viewMode === 'live' && state?.isLive"
          content="打开画中画"
          placement="bottom"
          :show-after="150"
        >
          <button class="icon-btn" type="button" aria-label="打开画中画" @click="onRestore">
            <el-icon><CopyDocument /></el-icon>
          </button>
        </el-tooltip>
        <el-tooltip v-if="viewMode === 'replay'" content="退出回放" placement="bottom" :show-after="150">
          <button class="icon-btn" type="button" aria-label="退出回放" @click="exitReplay">
            <el-icon><Back /></el-icon>
          </button>
        </el-tooltip>
        <!-- 画中画无边框、没有系统关闭键：提供与关窗同语义的收起按钮（仅停止观看），
             避免用户把「停止浏览器」的 ✕ 当成关窗而误杀 Agent 的浏览器 -->
        <el-tooltip v-if="variant === 'pip'" content="关闭画中画（仅停止观看）" placement="bottom" :show-after="150">
          <button class="icon-btn" type="button" aria-label="关闭画中画（仅停止观看）" @click="onHidePip">
            <el-icon><Close /></el-icon>
          </button>
        </el-tooltip>
      </span>
    </header>

    <div
      ref="liveBodyRef"
      class="live-body"
      :class="{ 'no-drag': variant === 'pip' }"
    >
      <template v-if="viewMode === 'live'">
        <canvas
          v-show="state?.frame"
          ref="canvasRef"
          class="live-canvas"
        ></canvas>
        <!-- 协作交互层（方案 2026-11-27 §7.1）：pointer 捕获（setPointerCapture 保证出界
             pointerup 仍回本层）+ 键盘 IME + 全量 preventDefault；PiP 形态永远只读 -->
        <div
          v-if="collabActive"
          ref="overlayRef"
          class="input-overlay"
          tabindex="0"
          role="application"
          aria-label="协作操作画面：鼠标键盘将直接作用于 Agent 的浏览器"
          @pointerdown="onOverlayPointerDown"
          @pointerup="onOverlayPointerUp"
          @pointercancel="onOverlayPointerCancel"
          @pointermove="onOverlayPointerMove"
          @pointerleave="onOverlayPointerLeave"
          @wheel.prevent="onOverlayWheel"
          @keydown="onOverlayKeyDown"
          @keyup="onOverlayKeyUp"
          @keypress="onOverlayKeyPress"
          @compositionstart="onCompositionStart"
          @compositionend="onOverlayCompositionEnd"
          @contextmenu.prevent
          @focus="onOverlayFocus"
          @blur="onOverlayBlur"
        ></div>
        <!-- ghost cursor：帧率低时维持「跟手」感，真实光标隐藏（§7.1）；P1 rAF 插值平滑（§16.1） -->
        <div v-if="collabActive && ghostPos" class="ghost-cursor" :style="ghostStyle"></div>
        <div v-if="frameStale && (collabActive || (variant === 'tab' && state?.isLive))" class="frame-stale-hint">画面延迟较高</div>
        <!-- 触摸反馈（§16.2）：touchStart 涟漪——远端画面有延迟，本地需要即时确认 -->
        <div
          v-if="ripple"
          :key="ripple.key"
          class="touch-ripple"
          :style="{ left: `${ripple.x - 18}px`, top: `${ripple.y - 18}px` }"
        ></div>
        <!-- 软键盘 trap（§16.2）：coarse pointer 无物理键盘，⌨ 唤起隐藏哨兵输入框承接 IME -->
        <button
          v-if="collabActive && isTouchDevice"
          class="soft-kbd-btn"
          type="button"
          aria-label="弹出软键盘"
          @click="focusSoftKeyboard"
        >⌨</button>
        <input
          v-if="collabActive && isTouchDevice"
          ref="softInputRef"
          class="soft-input"
          type="text"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          tabindex="-1"
          aria-hidden="true"
          @beforeinput="onSoftBeforeInput"
          @compositionstart="onSoftCompositionStart"
          @compositionend="onSoftCompositionEnd"
        />
        <!-- 直播结束后定格帧上的显式回放引导：右下角常驻入口在移动端不显眼，
             用户反馈「结束后找不到历史回放」（2026-11-28） -->
        <div
          v-if="variant === 'tab' && viewMode === 'live' && state && !state.isLive && state.stoppedReason && state.frame"
          class="live-ended-banner"
        >
          <span>本场直播已结束</span>
          <button type="button" class="ended-replay-btn" @click="enterReplay">查看历史回放</button>
        </div>
        <div v-if="!state?.frame" class="live-placeholder">
          <template v-if="state?.stoppedReason">
            <p class="placeholder-main">直播已结束</p>
            <p class="placeholder-sub">{{ stopReasonText }}</p>
          </template>
          <template v-else>
            <p class="placeholder-main">等待 Agent 打开浏览器…</p>
            <p class="placeholder-sub">Agent 使用 browser-use 技能操作浏览器时，画面会实时显示在这里</p>
          </template>
        </div>
        <!-- 回放入口（V202 §5.1）：Tab 内非直播态常驻（含结束后定格帧态），画布角落浮层 -->
        <button
          v-if="variant === 'tab' && !state?.isLive"
          type="button"
          class="replay-entry"
          @click="enterReplay"
        >历史回放</button>
      </template>
      <BrowserLiveReplay v-else :session-id="lockedSessionId" />
      <div v-if="viewMode === 'replay' && store.sessions[String(lockedSessionId ?? '')]?.isLive" class="live-resume-banner">
        <span>该会话正在进行新的直播</span>
        <button type="button" class="resume-btn" @click="exitReplay">切回实时</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 浏览器直播视图（方案 2026-11-20 v2 D4/D10）：画中画窗口（variant=pip，可拖动、双击放大）
 * 与主窗直播 Tab（variant=tab，可还原回画中画）共用同一组件。帧数据一律来自
 * browserLiveStore（Electron 下由主进程枢纽扇出；Web 下由 useStreamWS 直喂）。
 */
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { ElIcon } from 'element-plus'
import { Back, Close, CopyDocument, Pointer, VideoPause } from '@element-plus/icons-vue'
import { useBrowserLiveStore } from '../../stores/browserLive'
import { useSessionStore } from '../../stores/session'
import { isElectronClient } from '../../utils/platform'
import { BrowserInputSender, QualityReporter, TouchSlotAllocator, buildModifiers, detectMacPlatform, softBeforeInputEvents, translateKeyEvent } from '../../utils/browserLiveInput'
import type { BrowserInputEvent, BrowserTouchPoint } from '@mao/contracts'
import BrowserLiveReplay from './BrowserLiveReplay.vue'

const props = withDefaults(defineProps<{
  variant: 'pip' | 'tab'
  /** 指定观看的会话（Tab 宿主传的是 string 形态的会话 id）；缺省跟随最近活跃直播 */
  sessionId?: number | string | null
}>(), { sessionId: null })

const store = useBrowserLiveStore()
const sessionStore = useSessionStore()
const isElectron = isElectronClient()
const canvasRef = ref<HTMLCanvasElement | null>(null)
const liveBodyRef = ref<HTMLDivElement | null>(null)
const numericSessionId = computed<number | null>(() => {
  const raw = props.sessionId ?? store.activeSessionId
  if (raw == null) return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
})
const state = computed(() => {
  return numericSessionId.value != null ? store.sessions[String(numericSessionId.value)] ?? null : null
})

const title = computed(() => {
  if (viewMode.value === 'replay') return '浏览器回放'
  if (!state.value) return '浏览器直播'
  if (state.value.stoppedReason && !state.value.isLive) return '浏览器直播 · 已结束'
  if (!state.value.pageUrl) return '浏览器直播'
  let url = state.value.pageUrl
  try {
    const parsed = new URL(url)
    url = parsed.host + (parsed.pathname === '/' ? '' : parsed.pathname)
  } catch { /* 非 URL 原样展示（截断交给 CSS） */ }
  return url.length > 60 ? `${url.slice(0, 60)}…` : url
})

const STOP_REASON_TEXT: Record<string, string> = {
  browser_exit: '浏览器已关闭',
  session_end: '任务已结束',
  user_stop: '已手动停止浏览器',
  timeout: '直播超时',
  runner_exit: '直播进程退出',
  live_sync: '直播已结束',
}
const stopReasonText = computed(() => {
  const reason = state.value?.stoppedReason
  return reason ? STOP_REASON_TEXT[reason] ?? `原因：${reason}` : ''
})

// 只画最新帧：图像异步加载完成即覆盖画布，乱序/旧帧由 store 侧丢弃
let lastDrawnKey: string | null = null
let lastDrawnCanvas: HTMLCanvasElement | null = null
let pendingImage: HTMLImageElement | null = null
/** 当前显示 JPEG 的原始尺寸：协作坐标映射的降级 fallback（frame.width 历史上恒 0 不可用） */
const lastImageSize = ref<{ width: number; height: number } | null>(null)
function drawFrame(frame: string | Uint8Array | null | undefined) {
  if (!frame || !canvasRef.value) return
  // 去重键：字符串按值；字节形态按 seq 判重（Uint8Array 引用恒不等，方案 2026-11-28 §6.4.3）。
  // 去重必须带 canvas 元素身份（审计 2026-11-28 问题 4）：canvas 随 viewMode v-if 销毁
  // 重建，「同一帧补画」若只按键等值短路，退出回放回直播态就是纯黑屏（定格帧
  // 正是进回放前画的那帧，键相等、新 canvas 却是空白）
  const key = typeof frame === 'string' ? frame : `bytes:${state.value?.lastSeq ?? -1}`
  if (key === lastDrawnKey && canvasRef.value === lastDrawnCanvas) return
  lastDrawnKey = key
  lastDrawnCanvas = canvasRef.value
  const img = new Image()
  pendingImage = img
  let objectUrl: string | null = null
  const releaseUrl = () => {
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl)
      objectUrl = null
    }
  }
  img.onload = () => {
    releaseUrl()
    if (pendingImage !== img || !canvasRef.value) return
    const canvas = canvasRef.value
    canvas.width = img.naturalWidth || state.value?.width || canvas.clientWidth
    canvas.height = img.naturalHeight || state.value?.height || canvas.clientHeight
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      lastImageSize.value = { width: img.naturalWidth, height: img.naturalHeight }
    }
    const ctx = canvas.getContext('2d')
    ctx?.drawImage(img, 0, 0, canvas.width, canvas.height)
  }
  img.onerror = () => {
    releaseUrl()
    if (pendingImage === img) pendingImage = null
  }
  if (typeof frame === 'string') {
    img.src = `data:image/jpeg;base64,${frame}`
  } else {
    // 字节形态（CLOUD 二进制 / hub IPC）：Blob + object URL，零 base64 往返（§6.4.3）。
    // cast：TS 5.7 泛型 Uint8Array<ArrayBufferLike> 不入 BlobPart（共享缓冲守卫），此处缓冲私有
    objectUrl = URL.createObjectURL(new Blob([frame as unknown as BlobPart], { type: 'image/jpeg' }))
    img.src = objectUrl
  }
}
// 帧变化即画；另在挂载后补画一次——画中画窗挂载时快照帧可能已就位（store 灌入早于
// 懒加载组件的 watch 注册，immediate 触发时 canvasRef 尚为 null），不补画会黑屏
// 停在等待态（2026-11-21 Windows 真机 smoke）
watch(() => state.value?.frame, (frame) => { drawFrame(frame) })
onMounted(() => {
  drawFrame(state.value?.frame)
  consumeReplayBrowse()
})

// ---------- 回放模式（V202，技术方案 §5.1）----------
// 进入回放后锁定所属会话（BrowserLiveView 缺省跟随 activeSessionId，切会话不漂移）；
// 播放中该会话重新开播只在顶部提示 + 可一键切回实时，不自动打断复盘。
const viewMode = ref<'live' | 'replay'>('live')
const lockedSessionId = ref<number | null>(null)

function enterReplay() {
  lockedSessionId.value = numericSessionId.value
  viewMode.value = 'replay'
}

function exitReplay() {
  viewMode.value = 'live'
  lockedSessionId.value = null
  // canvas 随 viewMode 重新挂载，等渲染完成再补画，否则定格帧缺失
  void nextTick(() => drawFrame(state.value?.frame))
}

/** chip 无直播点击 → Tab 打开后落在回放列表（记账在 store：Tab 在点击后才创建，
 *  实例本地基线会吞掉未消费的请求，见评审 P1-1）。 */
function consumeReplayBrowse() {
  const request = store.consumeReplayBrowse()
  if (!request) return
  const target = request.sessionId != null ? Number(request.sessionId) : numericSessionId.value
  if (target == null || !Number.isFinite(target)) return
  lockedSessionId.value = target
  viewMode.value = 'replay'
}
watch(() => store.replayBrowse.seq, consumeReplayBrowse)

// ---------- 协作操作交互层（技术方案 2026-11-27 §7.1） ----------
// 只在 Tab 形态启用（P-1 后 PiP 永远只读）；开关不记住状态：每次显式开启、退出即失效。
const isMac = detectMacPlatform()
const collabActive = ref(false)
const overlayRef = ref<HTMLDivElement | null>(null)
const ghostPos = ref<{ x: number; y: number } | null>(null)
const frameStale = ref(false)
let sender: BrowserInputSender | null = null
let lastMapped: { x: number; y: number } | null = null
let composing = false
let staleTimer: ReturnType<typeof setInterval> | null = null

// ---------- P1/P2 扩展态（方案 §16） ----------
/** 触屏设备（coarse pointer）：协作走触摸语义 + 软键盘 trap + 画质起步 L1（弱网不过载） */
const isTouchDevice = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches
/** 触点槽位分配（§16.2）：浏览器 pointerId 大且不稳定，重映射为 [1,5] 最小空闲槽 */
const touchAllocator = new TouchSlotAllocator()
/** pointerId → 远端触点：touchMove 全量快照 / touchEnd 被释放触点的依据 */
const activeTouches = new Map<number, BrowserTouchPoint>()
/** 画质自适应上报器（§16.1）：与帧延迟提示共用 1s 心跳 */
let qualityReporter: QualityReporter | null = null
// 软键盘 trap（§16.2）：哨兵输入框（真实文本全被 preventDefault 拦下，value 恒为哨兵）
const softInputRef = ref<HTMLInputElement | null>(null)
/** 触摸涟漪（§16.2）：touchStart 即时确认（远端画面有延迟） */
const ripple = ref<{ x: number; y: number; key: number } | null>(null)
let rippleTimer: ReturnType<typeof setTimeout> | null = null
// ghost cursor 平滑（§16.1 P1）：rAF 插值逼近目标位置，低帧率下降低「跟不上手」的顿挫
const ghostTarget = { x: 0, y: 0 }
let ghostRaf: number | null = null

const agentRunning = computed(() =>
  numericSessionId.value != null && sessionStore.getSessionPhase(String(numericSessionId.value)) === 'RUNNING'
)
const canCollab = computed(() =>
  props.variant === 'tab'
  && viewMode.value === 'live'
  && state.value?.isLive === true
  && state.value?.startedControl === true
)
const inputUnsupportedSession = computed(() =>
  numericSessionId.value != null && store.inputUnsupported[String(numericSessionId.value)] === true
)
const collabTooltip = computed(() => {
  if (inputUnsupportedSession.value) return '采集端版本过旧，暂不支持协作操作'
  if (state.value?.startedControl !== true) return '采集端升级后支持操作'
  return collabActive.value ? '退出协作操作（Esc）' : '开启协作操作（画面有延迟）'
})
const ghostStyle = computed(() => (ghostPos.value
  ? { left: `${ghostPos.value.x - 5}px`, top: `${ghostPos.value.y - 5}px` }
  : {}))

function toggleCollab() {
  if (collabActive.value) exitCollab()
  else enterCollab()
}

function enterCollab() {
  if (!canCollab.value || inputUnsupportedSession.value) return
  sender?.stop()
  const sid = numericSessionId.value
  sender = new BrowserInputSender((batch) => store.inputBrowser(sid, batch))
  sender.updateFrameMeta(state.value?.frameMeta ?? null, lastImageSize.value)
  // 画质自适应（§16.1）：触屏起步 L1（把操作活跃提帧率从 10fps 压回 4fps），帧龄驱动升降档
  qualityReporter = new QualityReporter((level) => store.sendQuality(level, sid), { minLevel: isTouchDevice ? 1 : 0 })
  qualityReporter.start()
  collabActive.value = true
  void nextTick(() => overlayRef.value?.focus())
}

function exitCollab() {
  if (!collabActive.value) return
  collabActive.value = false
  releaseTouches()
  sender?.stop() // 冲刷残留 + 全量 keyUp 释放（停止转发的全路径都要防远端卡键，R6）
  sender = null
  qualityReporter = null
  ghostPos.value = null
  frameStale.value = false
  composing = false // 软键盘 v-if 摘除可能等不到 compositionend（评审 P1-1）：复位防 IME 状态卡死
  if (ghostRaf != null) { cancelAnimationFrame(ghostRaf); ghostRaf = null }
  if (rippleTimer != null) { clearTimeout(rippleTimer); rippleTimer = null; ripple.value = null }
  setCollabKeys(false)
}

/** 触摸全量释放（停止转发全路径）：空数组 touchEnd + 槽位/登记复位。 */
function releaseTouches() {
  if (activeTouches.size > 0) sender?.releaseAllTouches()
  activeTouches.clear()
  touchAllocator.clear()
}

/** overlay 聚焦 → 主进程屏蔽菜单加速键（Cmd+W/Q 等留给远端）；失焦 / 退出恢复。 */
function setCollabKeys(active: boolean) {
  if (isElectron) (window as any).electronAPI?.browserLive?.setCollabKeys?.(active)
}

function modsOf(e: { ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }): number {
  return buildModifiers({ ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey }, isMac)
}

/** 画布坐标 → 远端视口坐标（sender 内建三级降级：meta → naturalWidth → null 忽略）。 */
function canvasPoint(e: MouseEvent | WheelEvent): { x: number; y: number } | null {
  const canvas = canvasRef.value
  if (!canvas || !sender) return null
  const rect = canvas.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return null
  const dx = e.clientX - rect.left
  const dy = e.clientY - rect.top
  // 画布 letterbox 黑边（容器与帧宽高比不一致时 flex 居中留边）：出界忽略而非钳 0——
  // 钳 0 会变成远端视口左上角的真实点击（评审 P1-3）
  if (dx < 0 || dx > rect.width || dy < 0 || dy > rect.height) return null
  return sender.map(dx, dy, rect.width, rect.height)
}

function updateGhost(e: PointerEvent) {
  const canvas = canvasRef.value
  const body = liveBodyRef.value
  if (!canvas || !body) return
  const rect = canvas.getBoundingClientRect()
  const dx = e.clientX - rect.left
  const dy = e.clientY - rect.top
  if (dx < 0 || dx > rect.width || dy < 0 || dy > rect.height) {
    onOverlayPointerLeave()
    return
  }
  const bodyRect = body.getBoundingClientRect()
  ghostTarget.x = e.clientX - bodyRect.left
  ghostTarget.y = e.clientY - bodyRect.top
  if (ghostPos.value == null) ghostPos.value = { x: ghostTarget.x, y: ghostTarget.y }
  if (ghostRaf == null) ghostRaf = requestAnimationFrame(stepGhost)
}

/** rAF 插值（§16.1 P1 拖拽平滑）：每帧向目标位置收敛 30%，到位即停帧。 */
function stepGhost() {
  ghostRaf = null
  const pos = ghostPos.value
  if (pos == null) return
  const dx = ghostTarget.x - pos.x
  const dy = ghostTarget.y - pos.y
  if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return
  pos.x += dx * 0.3
  pos.y += dy * 0.3
  ghostRaf = requestAnimationFrame(stepGhost)
}

function onOverlayPointerLeave() {
  if (ghostRaf != null) { cancelAnimationFrame(ghostRaf); ghostRaf = null }
  ghostPos.value = null
}

const CLICK_WINDOW_MS = 500
const clickStats = new Map<string, { at: number; count: number }>()
/** 最近一次 press 的 clickCount：release 携带同值，远端才能合成 detail=2 的 dblclick（评审 P2-2） */
const lastClickCount = new Map<string, number>()
function clickCountOf(button: string): number {
  const now = Date.now()
  const s = clickStats.get(button)
  const count = s && now - s.at <= CLICK_WINDOW_MS ? Math.min(s.count + 1, 3) : 1
  clickStats.set(button, { at: now, count })
  return count
}
function buttonOf(b: number): 'left' | 'right' | 'middle' {
  return b === 2 ? 'right' : b === 1 ? 'middle' : 'left'
}

function pushMousePress(e: PointerEvent, type: 'mousePressed' | 'mouseReleased', fallback?: { x: number; y: number } | null) {
  if (!sender) return
  const p = canvasPoint(e) ?? fallback ?? null
  if (!p) return
  lastMapped = { x: Math.round(p.x), y: Math.round(p.y) }
  const button = buttonOf(e.button)
  let clickCount = 1
  if (type === 'mousePressed') {
    clickCount = clickCountOf(button)
    lastClickCount.set(button, clickCount)
  } else {
    clickCount = lastClickCount.get(button) ?? 1
  }
  const ev: BrowserInputEvent = { type, x: lastMapped.x, y: lastMapped.y, button, clickCount }
  const mods = modsOf(e)
  if (mods) ev.modifiers = mods
  sender.push(ev)
}

function onOverlayPointerDown(e: PointerEvent) {
  if (!sender) return
  e.preventDefault()
  // preventDefault 会阻断 mousedown 的默认聚焦：显式 focus，点回画布后键盘才能重新接管
  overlayRef.value?.focus()
  // 捕获 pointer：拖拽出画布后的 pointerup / pointercancel 仍回本层（否则远端按压卡死）
  overlayRef.value?.setPointerCapture?.(e.pointerId)
  // 触摸分流（§16.2）：pointerType=touch 走 CDP touch 事件，鼠标/触控笔照旧
  if (e.pointerType === 'touch') pushTouchStart(e)
  else pushMousePress(e, 'mousePressed')
}

function onOverlayPointerUp(e: PointerEvent) {
  if (!sender) return
  e.preventDefault()
  if (e.pointerType === 'touch') pushTouchEnd(e, 'touchEnd')
  // 释放点可能落在画布外（拖拽出界）：用最后已知映射位置补 mouseReleased
  else pushMousePress(e, 'mouseReleased', lastMapped)
}

function onOverlayPointerCancel(e: PointerEvent) {
  if (!sender) return
  if (e.pointerType === 'touch') pushTouchEnd(e, 'touchCancel')
  else pushMousePress(e, 'mouseReleased', lastMapped)
}

function onOverlayPointerMove(e: PointerEvent) {
  if (!sender) return
  updateGhost(e)
  if (e.pointerType === 'touch') {
    pushTouchMove(e)
    return
  }
  const p = canvasPoint(e)
  if (!p) return
  lastMapped = { x: Math.round(p.x), y: Math.round(p.y) }
  sender.push({ type: 'mouseMoved', x: lastMapped.x, y: lastMapped.y }, { dragging: e.buttons !== 0 })
}

function onOverlayWheel(e: WheelEvent) {
  if (!sender) return
  const p = canvasPoint(e)
  if (!p) return
  const ev: BrowserInputEvent = { type: 'mouseWheel', x: Math.round(p.x), y: Math.round(p.y), deltaX: e.deltaX, deltaY: e.deltaY }
  const mods = modsOf(e)
  if (mods) ev.modifiers = mods // Ctrl+滚轮（触控板捏合缩放）依赖 D10 的 modifiers
  sender.push(ev)
}

// ---------- 触摸分流（§16.2，POC 口径）：start=新增触点、move=活跃全量快照、end/cancel=被释放触点 ----------
function pushTouchStart(e: PointerEvent) {
  if (!sender) return
  const p = canvasPoint(e)
  if (!p) return
  const slot = touchAllocator.assign(e.pointerId)
  if (!slot) return // 超 5 指忽略（CDP touchPoints 上限 5）
  const point: BrowserTouchPoint = { x: Math.round(p.x), y: Math.round(p.y), id: slot }
  activeTouches.set(e.pointerId, point)
  spawnRipple(e)
  // 入队浅拷贝（评审 P2-4）：map 里的 point 会被 touchMove 原地更新，共享引用会把
  // 队列中未冲刷的 touchStart 坐标改写成移动后的位置（发送在 40ms 冲刷窗口之后）
  sender.push({ type: 'touchStart', points: [{ ...point }] })
}

function pushTouchMove(e: PointerEvent) {
  if (!sender) return
  const prev = activeTouches.get(e.pointerId)
  if (!prev) return // 未按下的滑动（触摸有隐式捕获，不应出现）
  const p = canvasPoint(e)
  if (p) { prev.x = Math.round(p.x); prev.y = Math.round(p.y) } // 出界沿用最后已知坐标
  // 全量快照逐点浅拷贝（评审 P2-4，理由同 touchStart）
  sender.push({ type: 'touchMove', points: [...activeTouches.values()].map((pt) => ({ ...pt })) })
}

function pushTouchEnd(e: PointerEvent, kind: 'touchEnd' | 'touchCancel') {
  if (!sender) return
  const prev = activeTouches.get(e.pointerId)
  if (!prev) return
  activeTouches.delete(e.pointerId)
  touchAllocator.release(e.pointerId)
  sender.push({ type: kind, points: [{ ...prev }] })
}

function spawnRipple(e: PointerEvent) {
  const body = liveBodyRef.value
  if (!body) return
  const bodyRect = body.getBoundingClientRect()
  ripple.value = { x: e.clientX - bodyRect.left, y: e.clientY - bodyRect.top, key: performance.now() }
  if (rippleTimer != null) clearTimeout(rippleTimer)
  rippleTimer = setTimeout(() => { ripple.value = null }, 500)
}

// ---------- 软键盘 trap（§16.2） ----------
// 哨兵字符：安卓软键盘在空输入框上按退格不产生 beforeinput，保留一个字符让
// deleteContentBackward 每次都能触发；真实输入全被 preventDefault 拦下，value 恒为哨兵。
const SOFT_SENTINEL = ' '

function focusSoftKeyboard() {
  resetSoftValue()
  softInputRef.value?.focus()
}

function resetSoftValue() {
  if (softInputRef.value && !composing) softInputRef.value.value = SOFT_SENTINEL
}

// 新挂载的 trap 一律重置哨兵与 IME 状态（复用上一个被摘除实例的 composing 可能是 true）
watch(softInputRef, (el) => {
  if (el) {
    el.value = SOFT_SENTINEL
    composing = false
  }
})

function onSoftBeforeInput(e: Event) {
  const ie = e as InputEvent
  if (composing || ie.isComposing) return // IME 合成段走 compositionend 整段 insertText（D4）
  // 映射下沉 utils 纯函数（softBeforeInputEvents，评审建议可测）：文本走 insertText
  // （与桌面 IME 同路，多字符 / emoji 可靠），退格 / 回车转键对，其余类型空数组
  for (const ev of softBeforeInputEvents(ie.inputType, ie.data ?? null)) sender?.push(ev)
  ie.preventDefault() // 真实输入不落 value（哨兵恒定，退格行为才可预测）
}

function onSoftCompositionStart() {
  composing = true
}

function onSoftCompositionEnd(e: CompositionEvent) {
  composing = false
  if (sender && e.data) sender.push({ type: 'insertText', text: e.data })
  resetSoftValue()
}

// 键盘（keydown→rawKeyDown、keypress→char，对齐浏览器原生事件流；macOS Cmd 翻译为远端 Ctrl）
function onOverlayKeyDown(e: KeyboardEvent) {
  if (!sender) return
  e.preventDefault()
  // IME 合成期的 Esc 是「取消候选/合成」的标准操作（审计问题 18）：判定须先于协作
  // 逃逸口，否则拼音用户清空候选串会整段退出协作、丢掉合成内容
  if (composing || e.isComposing) return
  if (e.key === 'Escape') { exitCollab(); return } // Esc = 退出协作（键盘逃逸口）
  const k = translateKeyEvent(e.key, e.code, e.keyCode, isMac)
  const ev: BrowserInputEvent = { type: 'keyDown', key: k.key, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode }
  const mods = modsOf(e)
  if (mods) ev.modifiers = mods
  sender.push(ev)
}

function onOverlayKeyUp(e: KeyboardEvent) {
  if (!sender) return
  if (composing || e.isComposing) return
  const k = translateKeyEvent(e.key, e.code, e.keyCode, isMac)
  const ev: BrowserInputEvent = { type: 'keyUp', key: k.key, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode }
  const mods = modsOf(e)
  if (mods) ev.modifiers = mods
  sender.push(ev)
}

function onOverlayKeyPress(e: KeyboardEvent) {
  if (!sender) return
  e.preventDefault()
  if (composing || e.isComposing) return
  // keypress 只在可打印键触发；单字符走 char（Space/符号都覆盖，Enter 等功能键走 rawKeyDown）
  if (e.key.length === 1) sender.push({ type: 'char', text: e.key })
}

// IME：合成期间暂停转发，compositionend 整段 insertText（D4——逐键会打碎拼音）
function onCompositionStart() {
  composing = true
}

function onOverlayCompositionEnd(e: CompositionEvent) {
  composing = false
  if (sender && e.data) sender.push({ type: 'insertText', text: e.data })
}

function onOverlayFocus() {
  setCollabKeys(true)
}

function onOverlayBlur() {
  setCollabKeys(false)
  releaseTouches() // 失焦即停止转发路径：触摸全量释放（防远端触点卡死）
  sender?.releaseAllMouse() // 补 mouseReleased：按住拖拽时切窗口，pointerup 落在别处收不到
  sender?.releaseAllKeys() // + 补 keyUp 防卡键
}

function onVisibilityChange() {
  if (document.hidden && collabActive.value) {
    setCollabKeys(false)
    releaseTouches()
    sender?.releaseAllMouse()
    sender?.releaseAllKeys()
  }
}

// 协作失效路径：直播结束 / 切回放 / 切会话 / 采集端不支持（sender 绑定创建时的 sid，
// 画布却跟随 activeSessionId 每帧漂移——不退出会把输入注入到「用户正在看的另一场直播」，
// 评审 P1-1）。unsupported 置位也退出（审计问题 25）：旧 sidecar 下 overlay 继续捕获
// 输入只会全部被吞，只有 Esc 能逃——入口禁用不是运行态
watch(
  () => [
    state.value?.isLive,
    viewMode.value,
    numericSessionId.value,
    numericSessionId.value != null && store.inputUnsupported[String(numericSessionId.value)] === true,
  ] as const,
  ([isLive, mode, , unsupported], prev) => {
    if (!collabActive.value) return
    if (isLive !== true || mode !== 'live' || prev[2] !== numericSessionId.value || unsupported === true) exitCollab()
  },
)

// 帧到达：刷新映射元数据（meta 帧级缺失沿用上一个，降级 fallback 用当前 JPEG 尺寸）；
// 同时通知画质上报器中断拥塞连续计（断流 ≠ 拥塞：焦点切换 / 窗口隐藏也停帧，评审 P2-6）
watch(() => state.value?.frame, () => {
  if (sender) sender.updateFrameMeta(state.value?.frameMeta ?? null, lastImageSize.value)
  qualityReporter?.noteFrame()
})

// 帧延迟提示（§7.1）+ 画质自适应心跳（§16.1）：协作开启或直播观看中每秒评估帧龄。
// 非协作观看同样提示（审计问题 34）：安卓后台回前台 WS 半开时画面静默冻结、无任何
// 提示——「假直播」比黑屏更误导。协作阈值 1.5s（跟手反馈敏感），纯观看放宽到 3s
watch([collabActive, () => state.value?.isLive], ([active, isLive]) => {
  if (active || isLive === true) {
    if (staleTimer != null) return
    staleTimer = setInterval(() => {
      const frameAge = Date.now() - (state.value?.lastFrameAt ?? 0)
      frameStale.value = frameAge > (collabActive.value ? 1500 : 3000)
      if (collabActive.value) qualityReporter?.tick(frameAge)
    }, 1000)
  } else if (staleTimer != null) {
    clearInterval(staleTimer)
    staleTimer = null
    frameStale.value = false
  }
})

function onStop() {
  store.stopBrowser(numericSessionId.value)
}

function onRestore() {
  store.restorePip()
}

function onHidePip() {
  store.hidePip()
}

// ---------- 按需推流（方案 2026-11-28 §6.4.3）：Tab 观看意图联动 ----------
// 观看钩子挂 onActivated/onDeactivated（不是 mounted/unmounted）：CenterTabContainer 包
// KeepAlive max=20 且组件 key 恒为 'browser-live'，切 Tab/切会话只 deactivated 不 unmount，
// LRU 逐出/页面刷新才真正卸载。激活中 activeSessionId 变化逐会话增减。PiP 形态不声明——
// PiP 观看由 hub 自知（isShowing 边沿）。回放模式仍算观看（拍板：组件挂载即观看，保守方向）。
const tabWatchSession = ref<number | null>(null)
let tabActivated = false
function declareTabWatch(sid: number | null) {
  if (props.variant !== 'tab') return
  if (tabWatchSession.value === sid) return
  const prev = tabWatchSession.value
  tabWatchSession.value = sid
  if (prev != null) store.setWatchIntent(prev, false)
  if (sid != null) store.setWatchIntent(sid, true)
}
watch(() => store.activeSessionId, (sid) => {
  if (tabActivated) declareTabWatch(sid ?? null)
})

onMounted(() => {
  document.addEventListener('visibilitychange', onVisibilityChange)
})

// KeepAlive 停用（程序化切走 center Tab）：DOM 摘除不派发 blur、也不触发卸载——
// 必须显式退出协作，否则菜单加速键屏蔽粘滞 + 远端卡键（评审 P1-2）
onDeactivated(() => {
  tabActivated = false
  declareTabWatch(null)
  exitCollab()
})

onActivated(() => {
  tabActivated = true
  declareTabWatch(store.activeSessionId ?? null)
  // 停用期间帧已推进：补画当前帧（与 exitReplay 的补画同因——canvas 随 viewMode 重挂）
  void nextTick(() => drawFrame(state.value?.frame))
})

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', onVisibilityChange)
  declareTabWatch(null) // 组件卸载（LRU 逐出/页面刷新）也是观看结束边沿
  exitCollab() // 组件卸载也是停止转发路径：冲刷 + 全量释放
  if (staleTimer != null) {
    clearInterval(staleTimer)
    staleTimer = null
  }
  if (ghostRaf != null) { cancelAnimationFrame(ghostRaf); ghostRaf = null }
  if (rippleTimer != null) { clearTimeout(rippleTimer); rippleTimer = null }
  pendingImage = null
})
</script>

<style scoped>
.browser-live {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  background: #101014;
  color: #e6e6eb;
  overflow: hidden;
  min-height: 0;
}
.variant-pip {
  border-radius: 10px;
}
.draggable {
  cursor: default;
}
/* 画中画：头部整条可拖动窗口（方案 D4），交互元素以 no-drag 排除 */
.variant-pip.draggable .live-header {
  -webkit-app-region: drag;
}
.variant-pip .no-drag {
  -webkit-app-region: no-drag;
}
.live-header {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 8px;
  background: #1a1a21;
  flex: none;
}
.drag-spacer {
  width: 52px;
  flex: none;
}
.live-title {
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  flex: 1;
}
.cli-chip {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 8px;
  background: #2c2c36;
  color: #a8a8b8;
  flex: none;
}
.agent-badge {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 8px;
  background: #2c2c36;
  color: #d9a441;
  flex: none;
}
.header-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.icon-btn-wrap {
  display: inline-flex;
}
.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #a8a8b8;
  cursor: pointer;
  padding: 0;
}
.icon-btn:hover {
  background: #2c2c36;
  color: #e6e6eb;
}
.icon-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.icon-btn.collab-on {
  background: #2c2c36;
  color: #4da3ff;
}
.live-body {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #101014;
}
.live-canvas {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
}
/* 协作交互层：真实光标隐藏（ghost cursor 接管跟手感），全量 preventDefault 抑制本地行为；
   touch-action: none 抑制触摸拖拽触发页面滚动/缩放手势（§16.2） */
.input-overlay {
  position: absolute;
  inset: 0;
  z-index: 1;
  outline: none;
  cursor: none;
  user-select: none;
  -webkit-user-select: none;
  touch-action: none;
}
/* 触摸涟漪（§16.2）：touchStart 即时确认，远端画面有延迟时维持操作信心 */
.touch-ripple {
  position: absolute;
  width: 36px;
  height: 36px;
  border-radius: 50%;
  border: 2px solid rgba(77, 163, 255, 0.8);
  background: rgba(77, 163, 255, 0.18);
  pointer-events: none;
  z-index: 2;
  animation: touch-ripple-fade 0.5s ease-out forwards;
}
@keyframes touch-ripple-fade {
  from { transform: scale(0.4); opacity: 0.9; }
  to { transform: scale(1.3); opacity: 0; }
}
/* 软键盘 trap（§16.2）：⌨ 按钮唤起隐藏哨兵输入框（1px 透明，只承接 IME） */
.soft-kbd-btn {
  position: absolute;
  right: 10px;
  bottom: 10px;
  z-index: 3;
  width: 34px;
  height: 34px;
  border-radius: 8px;
  border: 1px solid #2c2c36;
  background: rgba(26, 26, 33, 0.9);
  color: #c8c8d4;
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  touch-action: manipulation;
}
.soft-kbd-btn:hover {
  border-color: #4da3ff;
  color: #e6e6eb;
}
.soft-input {
  position: absolute;
  right: 8px;
  bottom: 8px;
  width: 1px;
  height: 1px;
  opacity: 0;
  border: none;
  padding: 0;
  background: transparent;
  color: transparent;
  caret-color: transparent;
  z-index: 2;
}
.ghost-cursor {
  position: absolute;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: rgba(77, 163, 255, 0.9);
  border: 1px solid rgba(255, 255, 255, 0.75);
  pointer-events: none;
  z-index: 2;
}
.frame-stale-hint {
  position: absolute;
  top: 8px;
  left: 12px;
  z-index: 2;
  padding: 2px 8px;
  font-size: 11px;
  border-radius: 8px;
  background: rgba(26, 26, 33, 0.92);
  border: 1px solid #4a3a20;
  color: #d9a441;
  pointer-events: none;
}
.live-ended-banner {
  position: absolute;
  top: 8px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 12px;
  background: rgba(26, 26, 33, 0.92);
  border: 1px solid #4a3a20;
  border-radius: 8px;
  font-size: 11px;
  color: #d9a441;
  z-index: 2;
}
.ended-replay-btn {
  border: none;
  background: transparent;
  color: #4da3ff;
  cursor: pointer;
  font-size: 11px;
  padding: 0;
}
.live-placeholder {
  padding: 12px;
  text-align: center;
  color: #6e6e80;
}
.replay-entry {
  position: absolute;
  right: 12px;
  bottom: 12px;
  z-index: 2;
  padding: 5px 14px;
  font-size: 12px;
  border: 1px solid #2c2c36;
  border-radius: 8px;
  background: rgba(26, 26, 33, 0.9);
  color: #c8c8d4;
  cursor: pointer;
}
.replay-entry:hover {
  border-color: #4da3ff;
  color: #e6e6eb;
}
.live-resume-banner {
  position: absolute;
  top: 8px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 12px;
  background: rgba(26, 26, 33, 0.92);
  border: 1px solid #4a3a20;
  border-radius: 8px;
  font-size: 11px;
  color: #d9a441;
  z-index: 2;
}
.resume-btn {
  border: none;
  background: transparent;
  color: #4da3ff;
  cursor: pointer;
  font-size: 11px;
  padding: 0;
}
.placeholder-main {
  font-size: 13px;
  margin: 0 0 6px;
  color: #9a9aae;
}
.placeholder-sub {
  font-size: 11px;
  margin: 0;
  max-width: 240px;
}
</style>
