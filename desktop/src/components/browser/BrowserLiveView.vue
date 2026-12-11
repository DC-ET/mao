<template>
  <div class="browser-live" :class="[`variant-${variant}`, { draggable: variant === 'pip' }]">
    <header class="live-header">
      <span v-if="variant === 'pip'" class="drag-spacer" aria-hidden="true"></span>
      <!-- Tab 实时模式：居中地址栏（刷新 + URL + 复制），替代旧版左上角纯文本地址；
           PiP 小窗 / 回放 / 非实时仍走下方纯文本标题 -->
      <div v-if="variant === 'tab' && viewMode === 'live'" class="address-bar">
        <div class="addr-pill">
          <el-tooltip content="刷新页面" placement="bottom" :show-after="150" :disabled="!canReload">
            <button
              class="addr-icon-btn"
              type="button"
              aria-label="刷新当前页面"
              :disabled="!canReload"
              @click="onReload"
            >
              <el-icon><RefreshRight /></el-icon>
            </button>
          </el-tooltip>
          <span class="addr-url" :class="{ 'is-placeholder': !displayUrl }" :title="fullUrl || title">
            {{ displayUrl || '等待浏览器打开…' }}
          </span>
          <el-tooltip content="复制地址" placement="bottom" :show-after="150" :disabled="!fullUrl">
            <button
              class="addr-icon-btn"
              type="button"
              aria-label="复制页面地址"
              :disabled="!fullUrl"
              @click="copyUrl"
            >
              <el-icon><CopyDocument /></el-icon>
            </button>
          </el-tooltip>
        </div>
      </div>
      <span v-else class="live-title" :title="state?.pageUrl || ''">{{ title }}</span>
      <span v-if="viewMode === 'live' && state?.cliSession && state.cliSession !== 'default'" class="cli-chip">{{ state.cliSession }}</span>
      <!-- 「Agent 执行中」徽标（决策记录：做，非阻断纯提示）：Agent 的命令可能与用户输入交织 -->
      <span v-if="viewMode === 'live' && agentRunning" class="agent-badge" title="Agent 的命令可能与你的输入交织">Agent 执行中</span>
      <span class="header-actions" :class="{ 'no-drag': variant === 'pip' }">
        <!-- 显示设置：画质/帧率两旋钮手动档。旧采集端仅支持前三档，超清回退高清；
             帧率旋钮仅在 sidecar manualQuality
             能力（新 sidecar + 新壳通道）下可用。仅 Tab 形态提供（PiP 只读观看）。
             弹层必须用 virtual-triggering 挂到按钮 ref 上：#reference 里嵌 el-tooltip
             时 ElPopperTrigger 解析不到真实元素（tooltip 根是 fragment），点击监听绑
             不上，弹层永远打不开而 tooltip 照常弹（曾致点齿轮“没反应”）。 -->
        <el-tooltip
          v-if="variant === 'tab' && viewMode === 'live' && state?.isLive"
          content="显示设置（画质与帧率）"
          placement="bottom"
          :show-after="150"
          :disabled="prefsOpen"
        >
          <button ref="prefsTriggerRef" class="icon-btn" type="button" aria-label="显示设置（画质与帧率）">
            <el-icon><Setting /></el-icon>
          </button>
        </el-tooltip>
        <el-popover
          v-if="variant === 'tab' && viewMode === 'live' && state?.isLive"
          :virtual-ref="prefsTriggerRef"
          virtual-triggering
          trigger="click"
          placement="bottom-end"
          :width="216"
          :show-after="150"
          @before-enter="prefsOpen = true"
          @after-leave="prefsOpen = false"
        >
          <div class="display-prefs">
            <div class="pref-row pref-row-stacked">
              <span class="pref-label">画质</span>
              <el-segmented
                :model-value="displayQuality"
                :options="qualityOptions"
                size="small"
                aria-label="画质档位"
                @change="(v: number) => onQualityChange(v as BrowserQualityLevel)"
              />
            </div>
            <div class="pref-row">
              <span class="pref-label">帧率</span>
              <el-tooltip
                :content="manualQualityAvailable ? '' : '采集端升级后支持帧率调节'"
                placement="top"
                :show-after="150"
                :disabled="manualQualityAvailable"
              >
                <el-segmented
                  :model-value="prefs.fps"
                  :options="FPS_OPTIONS"
                  size="small"
                  :disabled="!manualQualityAvailable"
                  aria-label="帧率档位（帧每秒）"
                  @change="(v: number) => onFpsChange(v as 4 | 8 | 12)"
                />
              </el-tooltip>
            </div>
            <p class="pref-hint">{{ manualQualityAvailable ? '按你的网速选择，立即生效；超清更耗流量' : '超清需升级采集端，当前以高清播放' }}</p>
          </div>
        </el-popover>
        <!-- 停止浏览器：同上用 virtual-triggering（#reference 嵌 el-tooltip 点不开）；
             图标按钮统一用 el-tooltip（:show-after 快速出现），弹层开着时禁用防叠影 -->
        <el-tooltip
          v-if="viewMode === 'live' && state?.isLive"
          content="停止浏览器"
          placement="bottom"
          :show-after="150"
          :disabled="stopConfirmOpen"
        >
          <button ref="stopTriggerRef" class="icon-btn" type="button" aria-label="停止浏览器">
            <el-icon><VideoPause /></el-icon>
          </button>
        </el-tooltip>
        <el-popconfirm
          v-if="viewMode === 'live' && state?.isLive"
          :virtual-ref="stopTriggerRef"
          virtual-triggering
          title="停止浏览器？Agent 后续的浏览器操作将失败。"
          confirm-button-text="停止"
          cancel-button-text="取消"
          width="240"
          @confirm="onStop"
          @before-show="stopConfirmOpen = true"
          @before-hide="stopConfirmOpen = false"
        />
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
        <!-- 协作交互层（常开协作方案 2026-11-28，源于 2026-11-27 §7.1）：直播 Tab 常开——
             pointer 捕获（setPointerCapture 保证出界 pointerup 仍回本层）+ 键盘 IME +
             全量 preventDefault；键盘模式=焦点（点画布=远端键盘，点聊天框=本地键盘）。
             PiP 形态与回放永远只读 -->
        <div
          v-if="inputOverlayActive"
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
        <div v-if="inputOverlayActive && ghostPos" class="ghost-cursor" :style="ghostStyle"></div>
        <!-- 只读降级提示（承接原协作按钮 tooltip 语义）：直播中但采集端不支持输入注入 -->
        <div v-if="readonlyHint" class="frame-stale-hint">{{ readonlyHint }}</div>
        <div v-if="connectionStale && variant === 'tab' && viewMode === 'live' && state?.isLive" class="frame-stale-hint">连接异常，画面可能已冻结</div>
        <!-- 触摸反馈（§16.2）：touchStart 涟漪——远端画面有延迟，本地需要即时确认 -->
        <div
          v-if="ripple"
          :key="ripple.key"
          class="touch-ripple"
          :style="{ left: `${ripple.x - 18}px`, top: `${ripple.y - 18}px` }"
        ></div>
        <!-- 文字 trap：真实 input 才能接住 Mac 输入法和本机粘贴。触屏点 ⌨ 聚焦；
             桌面点画面即聚焦，并挪到点击处，让输入法候选窗贴着远端光标。 -->
        <button
          v-if="inputOverlayActive && isTouchDevice"
          class="soft-kbd-btn"
          type="button"
          aria-label="弹出软键盘"
          @click="focusSoftKeyboard"
        >⌨</button>
        <input
          v-if="inputOverlayActive"
          ref="softInputRef"
          class="soft-input"
          :class="{ 'touch-anchor': isTouchDevice }"
          :style="textTrapStyle"
          type="text"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          tabindex="-1"
          aria-hidden="true"
          data-1p-ignore="true"
          data-lpignore="true"
          @beforeinput="onSoftBeforeInput"
          @compositionstart="onSoftCompositionStart"
          @compositionend="onSoftCompositionEnd"
          @keydown="onTrapKeyDown"
          @keyup="onTrapKeyUp"
          @paste="onTrapPaste"
          @focus="onSoftFocus"
          @blur="onSoftBlur"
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
          <!-- 直播已开但还没收到任何帧（页面未变化 / 采集刚恢复）：与「还没开播」区分，
               否则用户会以为 Agent 没打开浏览器（2026-11-30 会话 1351 反馈） -->
          <template v-else-if="state?.isLive">
            <p class="placeholder-main">直播已连接，等待画面…</p>
            <p class="placeholder-sub">Agent 操作浏览器出现画面变化时会实时显示在这里</p>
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
import { ElIcon, ElMessage } from 'element-plus'
import { Back, Close, CopyDocument, RefreshRight, Setting, VideoPause } from '@element-plus/icons-vue'
import { useBrowserLiveStore } from '../../stores/browserLive'
import { useSessionStore } from '../../stores/session'
import { isElectronClient } from '../../utils/platform'
import { copyText } from '../../utils/clipboard'
import { BrowserInputSender, TouchSlotAllocator, buildModifiers, detectMacPlatform, insertTextEvents, softBeforeInputEvents, translateKeyEvent, trapKeyAction } from '../../utils/browserLiveInput'
import { FPS_OPTIONS, QUALITY_OPTIONS, effectiveQualityOf, loadDisplayPrefs, qualityControlOf, saveDisplayPrefs } from '../../utils/browserLiveDisplayPrefs'
import type { BrowserLiveDisplayPrefs } from '../../utils/browserLiveDisplayPrefs'
import type { BrowserInputEvent, BrowserQualityLevel, BrowserTouchPoint } from '@mao/contracts'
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
// 直播工具条弹层挂点：el-popover / el-popconfirm 以 virtual-triggering 挂到这两个按钮上
//（#reference 里嵌 el-tooltip 会让 ElPopperTrigger 解析不到真实元素，弹层点不开）
const prefsTriggerRef = ref<HTMLButtonElement>()
const stopTriggerRef = ref<HTMLButtonElement>()
const prefsOpen = ref(false)
const stopConfirmOpen = ref(false)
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

// ---------- 居中地址栏（真实浏览器观感：刷新 + URL + 复制） ----------
/** 完整地址（复制 / tooltip 用）；无地址时为空串 */
const fullUrl = computed(() => (state.value?.pageUrl || '').trim())
/** 地址栏展示文本：去掉协议、保留 host+path+query；非 http(s) 原样显示，超长交给 CSS 省略号 */
const displayUrl = computed(() => simplifyPageUrl(fullUrl.value))
/** 刷新可用：直播中且采集端声明支持协作控制（reload 复用 input 通道与页面路由）。
 *  旧采集端不识别 reload 时在事件校验处静默丢弃（与未知帧忽略同口径），不影响画面与其他操作。 */
const canReload = computed(() =>
  state.value?.isLive === true && state.value?.startedControl === true
)

function simplifyPageUrl(raw: string): string {
  if (!raw) return ''
  try {
    const parsed = new URL(raw)
    return parsed.host + (parsed.pathname === '/' ? '' : parsed.pathname) + parsed.search
  } catch {
    return raw
  }
}

async function copyUrl() {
  const url = fullUrl.value
  if (!url) return
  const ok = await copyText(url)
  if (ok) ElMessage.success('页面地址已复制')
  else ElMessage.error('复制失败，请手动选择地址复制')
}

/** 刷新远端浏览器当前页：经协作输入通道发无参数 reload 事件，采集端翻译为 CDP Page.reload
 *  （合成 F5/Ctrl+R 到不了浏览器进程的刷新命令，必须 Page.reload）。targetId 取最新帧
 *  meta，缺省 null 由采集端回退最近出帧页。 */
function onReload() {
  const sid = numericSessionId.value
  if (sid == null || !canReload.value) return
  const targetId = state.value?.frameMeta?.targetId ?? null
  store.inputBrowser(sid, { targetId, events: [{ type: 'reload' }] })
}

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
// 工具条随直播 v-if 整体卸载时弹层不走 after-leave，开关状态会滞留 true（下次直播
// tooltip 被误禁用）：工具条条件一变就重置
watch([() => props.variant, viewMode, () => state.value?.isLive], () => {
  prefsOpen.value = false
  stopConfirmOpen.value = false
})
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

// ---------- 协作操作交互层（常开协作方案 2026-11-28，源于 2026-11-27 §7.1） ----------
// 只在 Tab 形态启用（P-1 后 PiP 永远只读）；协作常开：满足能力条件即挂 overlay 并激活
// 输入转发，开关已删。KeepAlive 停用期间 DOM 摘除（不派发 blur 也不卸载），tabDeactivated
// 参与条件让转发随激活态启停（评审 P1-2 同语义）。
const isMac = detectMacPlatform()
const tabDeactivated = ref(false)
const overlayRef = ref<HTMLDivElement | null>(null)
const ghostPos = ref<{ x: number; y: number } | null>(null)
const connectionStale = ref(false)
let sender: BrowserInputSender | null = null
let lastMapped: { x: number; y: number } | null = null
let composing = false
let staleTimer: ReturnType<typeof setInterval> | null = null

// ---------- P1/P2 扩展态（方案 §16） ----------
/** 触屏设备（coarse pointer）：协作走触摸语义 + 软键盘 trap */
const isTouchDevice = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches
/** 触点槽位分配（§16.2）：浏览器 pointerId 大且不稳定，重映射为 [1,5] 最小空闲槽 */
const touchAllocator = new TouchSlotAllocator()
/** pointerId → 远端触点：touchMove 全量快照 / touchEnd 被释放触点的依据 */
const activeTouches = new Map<number, BrowserTouchPoint>()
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
const inputUnsupportedSession = computed(() =>
  numericSessionId.value != null && store.inputUnsupported[String(numericSessionId.value)] === true
)
/** 协作常开条件（Tab 形态）：live + startedControl + 未降级，且未被 KeepAlive 停用。 */
const inputOverlayActive = computed(() =>
  props.variant === 'tab'
  && !tabDeactivated.value
  && viewMode.value === 'live'
  && state.value?.isLive === true
  && state.value?.startedControl === true
  && !inputUnsupportedSession.value
)
/** sidecar 双旋钮能力（manualQuality 能力端 = 新 sidecar；Electron 旧壳不会回填该标记，
 *  帧率旋钮随之禁用——发布倾斜防护由通道可用性 + 快照回填天然覆盖） */
const manualQualityAvailable = computed(() => state.value?.manualQuality === true)
const displayQuality = computed(() => effectiveQualityOf(prefs.value, manualQualityAvailable.value))
const qualityOptions = computed(() => QUALITY_OPTIONS.map((option) => ({
  ...option,
  disabled: option.value === 3 && !manualQualityAvailable.value,
})))
/** 只读降级提示（承接原协作按钮 tooltip 语义）：直播中但交互层不可用 */
const readonlyHint = computed(() => {
  if (props.variant !== 'tab' || viewMode.value !== 'live' || state.value?.isLive !== true) return ''
  if (inputUnsupportedSession.value) return '采集端版本过旧，暂不支持操作'
  if (state.value?.startedControl !== true) return '采集端升级后支持操作'
  return ''
})
const ghostStyle = computed(() => (ghostPos.value
  ? { left: `${ghostPos.value.x - 5}px`, top: `${ghostPos.value.y - 5}px` }
  : {}))

/** 激活输入转发：sender 绑定创建时的 sid（会话切换必须重建，评审 P1-1 同语义）。 */
function setupInputSender() {
  if (sender != null) return
  const sid = numericSessionId.value
  sender = new BrowserInputSender((batch) => store.inputBrowser(sid, batch))
  sender.updateFrameMeta(state.value?.frameMeta ?? null, lastImageSize.value)
}

/** 停止转发的全路径收敛点：冲刷残留 + 全量 keyUp/touch 释放（防远端卡键，R6）。 */
function teardownInputSender() {
  if (sender == null) {
    setCollabKeys(false)
    return
  }
  releaseTouches()
  sender.stop() // 冲刷残留 + 全量 keyUp 释放（停止转发的全路径都要防远端卡键，R6）
  sender = null
  ghostPos.value = null
  connectionStale.value = false
  composing = false // 软键盘 v-if 摘除可能等不到 compositionend（评审 P1-1）：复位防 IME 状态卡死
  if (ghostRaf != null) { cancelAnimationFrame(ghostRaf); ghostRaf = null }
  if (rippleTimer != null) { clearTimeout(rippleTimer); rippleTimer = null; ripple.value = null }
  setCollabKeys(false)
}

// 常开协作生命周期：能力条件翻转驱动创建/销毁（直播结束 / 切回放 / 降级 / 停用都收敛到
// inputOverlayActive 翻转——原显式开关的 7 条失效路径等价覆盖）。immediate：刷新/
// 重挂载落在直播中时（条件初始即真）也要建 sender，否则 overlay 捕获事件全被吞
watch(inputOverlayActive, (active) => {
  if (active) setupInputSender()
  else teardownInputSender()
}, { immediate: true })
// 会话切换：画布跟随 activeSessionId 每帧漂移，sender 绑定旧 sid 必须重建（评审 P1-1）；
// 两会话都满足条件时 computed 不翻转，这里显式换绑。
watch(numericSessionId, () => {
  if (!inputOverlayActive.value) return
  teardownInputSender()
  setupInputSender()
})

/** 触摸全量释放（停止转发全路径）：空数组 touchEnd + 槽位/登记复位。 */
function releaseTouches() {
  if (activeTouches.size > 0) sender?.releaseAllTouches()
  activeTouches.clear()
  touchAllocator.clear()
}

/** overlay 聚焦 → 主进程屏蔽菜单加速键（Cmd+W/Q 等留给远端）；失焦 / 退出恢复。 */
function setCollabKeys(active: boolean) {
  if (isElectron) window.electronAPI?.browserLive?.setCollabKeys?.(active)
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
  // preventDefault 会阻断 mousedown 的默认聚焦。触屏仍聚焦 overlay（避免每次点按都弹出软键盘）；
  // 鼠标 / 触控笔聚焦隐藏输入框，Mac 才能把字符和输入法交出来。
  if (e.pointerType === 'touch') overlayRef.value?.focus()
  else focusTextTrap(e)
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

const textTrapPos = ref<{ x: number; y: number } | null>(null)
const textTrapStyle = computed(() => {
  if (isTouchDevice || textTrapPos.value == null) return undefined
  return { left: `${textTrapPos.value.x}px`, top: `${textTrapPos.value.y}px` }
})
/** paste 事件与剪贴板回落互斥：谁先写进远端，另一个就放弃 */
let pasteGen = 0
/** 输入法刚提交的文本：紧接着的 beforeinput insertText 同文不再送一次 */
let lastCompositionText = ''
let lastCompositionAt = 0

function focusSoftKeyboard() {
  focusTextTrap()
}

function focusTextTrap(e?: PointerEvent) {
  if (e != null) {
    const body = liveBodyRef.value
    if (body) {
      const rect = body.getBoundingClientRect()
      textTrapPos.value = {
        x: Math.max(0, e.clientX - rect.left),
        y: Math.max(0, e.clientY - rect.top),
      }
    }
  }
  resetSoftValue()
  const el = softInputRef.value
  if (el) el.focus({ preventScroll: true })
  else overlayRef.value?.focus()
}

function resetSoftValue() {
  const el = softInputRef.value
  if (!el || composing) return
  el.value = SOFT_SENTINEL
  try { el.setSelectionRange(el.value.length, el.value.length) } catch { /* 未聚焦时选区会抛 */ }
}

function pushInsertText(text: string) {
  if (!sender || !text) return
  for (const ev of insertTextEvents(text)) sender.push(ev)
}

async function readLocalClipboardText(): Promise<string> {
  const read = (window as { electronAPI?: { readClipboardText?: () => Promise<string> } }).electronAPI?.readClipboardText
  if (typeof read === 'function') {
    try {
      const text = await read()
      return typeof text === 'string' ? text : ''
    } catch {
      return ''
    }
  }
  try {
    return await navigator.clipboard.readText()
  } catch {
    return ''
  }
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
  // 部分输入法在 compositionend 之后再补一条同文 insertText，吞掉避免打出两个词
  if (ie.inputType === 'insertText' && ie.data && ie.data === lastCompositionText && Date.now() - lastCompositionAt < 50) {
    ie.preventDefault()
    queueMicrotask(() => resetSoftValue())
    return
  }
  // 映射下沉 utils 纯函数（softBeforeInputEvents，评审建议可测）：文本走 insertText
  // （与桌面 IME 同路，多字符 / emoji 可靠），退格 / 回车转键对，其余类型空数组
  for (const ev of softBeforeInputEvents(ie.inputType, ie.data ?? null)) sender?.push(ev)
  ie.preventDefault() // 真实输入不落 value（哨兵恒定，退格行为才可预测）
  queueMicrotask(() => resetSoftValue())
}

function onSoftCompositionStart() {
  composing = true
}

function onSoftCompositionEnd(e: CompositionEvent) {
  composing = false
  if (e.data) {
    lastCompositionText = e.data
    lastCompositionAt = Date.now()
    if (sender) sender.push({ type: 'insertText', text: e.data })
  }
  resetSoftValue()
}

function pushKey(e: KeyboardEvent, type: 'keyDown' | 'keyUp') {
  if (!sender) return
  const k = translateKeyEvent(e.key, e.code, e.keyCode, isMac)
  const ev: BrowserInputEvent = { type, key: k.key, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode }
  const mods = modsOf(e)
  if (mods) ev.modifiers = mods
  sender.push(ev)
}

function trapMods(e: KeyboardEvent) {
  return {
    key: e.key,
    composing: composing || e.isComposing,
    ctrl: e.ctrlKey,
    alt: e.altKey,
    meta: e.metaKey,
    shift: e.shiftKey,
  }
}

// 隐藏输入框上的键：字符走 beforeinput → insertText；粘贴读本机剪贴板；其余键照旧转发
function onTrapKeyDown(e: KeyboardEvent) {
  if (!sender) return
  const action = trapKeyAction(trapMods(e))
  if (action === 'paste') {
    const gen = ++pasteGen
    if (isElectron) e.preventDefault()
    window.setTimeout(() => {
      if (gen !== pasteGen) return
      void readLocalClipboardText().then((text) => {
        if (gen !== pasteGen) return
        pasteGen += 1
        pushInsertText(text)
        resetSoftValue()
      })
    }, 0)
    return
  }
  if (action === 'ignore') return
  e.preventDefault()
  pushKey(e, 'keyDown')
}

function onTrapKeyUp(e: KeyboardEvent) {
  if (!sender) return
  if (trapKeyAction(trapMods(e)) !== 'forward') return
  e.preventDefault()
  pushKey(e, 'keyUp')
}

function onTrapPaste(e: ClipboardEvent) {
  pasteGen += 1
  e.preventDefault()
  pushInsertText(e.clipboardData?.getData('text/plain') ?? '')
  resetSoftValue()
}

function onSoftFocus() {
  setCollabKeys(true)
}

function onSoftBlur() {
  setCollabKeys(false)
  sender?.releaseAllKeys()
}

// 键盘（keydown→rawKeyDown、keypress→char，对齐浏览器原生事件流；macOS Cmd 翻译为远端 Ctrl）
function onOverlayKeyDown(e: KeyboardEvent) {
  if (!sender) return
  e.preventDefault()
  // IME 合成期的 Esc 是「取消候选/合成」的标准操作（审计问题 18）：合成期一律不转发
  if (composing || e.isComposing) return
  // Esc 转发给远端（常开协作方案 2026-11-28 拍板）：真浏览器语义，远端页面可收 Esc；
  // 本地键盘通过焦点自然归还（点聊天框即回本地），不再有「退出协作」逃逸口
  pushKey(e, 'keyDown')
}

function onOverlayKeyUp(e: KeyboardEvent) {
  if (!sender) return
  if (composing || e.isComposing) return
  pushKey(e, 'keyUp')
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
  // 桌面焦点落到 overlay 时改交隐藏输入框，否则 Mac 仍然产不出字符
  if (!isTouchDevice && softInputRef.value) {
    softInputRef.value.focus({ preventScroll: true })
    return
  }
  setCollabKeys(true)
}

function onOverlayBlur() {
  setCollabKeys(false)
  releaseTouches() // 失焦即停止转发路径：触摸全量释放（防远端触点卡死）
  sender?.releaseAllMouse() // 补 mouseReleased：按住拖拽时切窗口，pointerup 落在别处收不到
  sender?.releaseAllKeys() // + 补 keyUp 防卡键
}

function onVisibilityChange() {
  if (document.hidden && inputOverlayActive.value) {
    setCollabKeys(false)
    releaseTouches()
    sender?.releaseAllMouse()
    sender?.releaseAllKeys()
  }
}

// 帧到达：刷新映射元数据（meta 帧级缺失沿用上一个，降级 fallback 用当前 JPEG 尺寸）
watch(() => state.value?.frame, () => {
  if (sender) sender.updateFrameMeta(state.value?.frameMeta ?? null, lastImageSize.value)
})

// 连接异常提示（方案 C，2026-12-09）：直播观看中每秒评估 WS pong 时刻，超过 12s 没
// 收到 pong 才提示。旧实现看帧龄 >1.5s（审计问题 34：安卓后台回前台 WS 半开时画面
// 静默冻结），但浏览器直播帧是 CDP「画面变化才出」——静态页本来就没有新帧，帧龄
// 判定会把正常页面误报成「延迟较高」。pong 是 WS 链路存活的直接证据，既保留半开
// 检测，又不会因页面静止误报；无 pong 提供者（PiP 窗 / 测试环境）不提示。
//（immediate：刷新落在直播中时定时器也要起，否则半开断流永不提示——审计 34 同因）
watch(() => state.value?.isLive, (isLive) => {
  if (isLive === true) {
    if (staleTimer != null) return
    const evaluate = () => { connectionStale.value = store.isTransportStale() }
    evaluate()
    staleTimer = setInterval(evaluate, 1000)
  } else if (staleTimer != null) {
    clearInterval(staleTimer)
    staleTimer = null
    connectionStale.value = false
  }
}, { immediate: true })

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

// ---------- 显示偏好（常开协作方案 2026-11-28）：画质/帧率手动档上报 ----------
// 应用时机：Tab 激活且在播（含 KeepAlive 重激活）、会话切换、新一场开播（sidecar 参数
// 随进程复位需重报）、用户改档。幂等重报被后端 1/s+burst5 限速容忍，载荷由采集端能力
// 决定形态（manualQuality → {quality,fps}；否则 legacy {level}）。
const prefs = ref<BrowserLiveDisplayPrefs>(loadDisplayPrefs())
function applyDisplayPrefs() {
  if (props.variant !== 'tab') return // PiP 只读观看，不是画质控制面（Tab 是唯一上报入口）
  const sid = numericSessionId.value
  if (sid == null) return
  if (viewMode.value !== 'live' || state.value?.isLive !== true) return
  store.sendQuality(qualityControlOf(prefs.value, manualQualityAvailable.value), sid)
}
function onQualityChange(quality: BrowserQualityLevel) {
  prefs.value = { ...prefs.value, quality }
  saveDisplayPrefs(prefs.value)
  applyDisplayPrefs()
}
function onFpsChange(fps: 4 | 8 | 12) {
  prefs.value = { ...prefs.value, fps }
  saveDisplayPrefs(prefs.value)
  applyDisplayPrefs()
}
// 新一场开播（含订阅重放 started 后 isLive 翻转）：sidecar 采集参数随进程/场次复位，重报偏好
//（immediate：刷新落在直播中时首报一次，否则新会话一直停在 sidecar 默认档）
watch([() => state.value?.isLive, numericSessionId], ([isLive]) => {
  if (isLive === true) applyDisplayPrefs()
}, { immediate: true })

onMounted(() => {
  document.addEventListener('visibilitychange', onVisibilityChange)
})

// KeepAlive 停用（程序化切走 center Tab）：DOM 摘除不派发 blur、也不触发卸载——
// tabDeactivated 翻转让 inputOverlayActive 归 false，转发随激活态启停（评审 P1-2 同语义）
onDeactivated(() => {
  tabActivated = false
  declareTabWatch(null)
  tabDeactivated.value = true
})

onActivated(() => {
  tabActivated = true
  tabDeactivated.value = false
  declareTabWatch(store.activeSessionId ?? null)
  applyDisplayPrefs()
  // 停用期间帧已推进：补画当前帧（与 exitReplay 的补画同因——canvas 随 viewMode 重挂）
  void nextTick(() => drawFrame(state.value?.frame))
})

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', onVisibilityChange)
  declareTabWatch(null) // 组件卸载（LRU 逐出/页面刷新）也是观看结束边沿
  teardownInputSender() // 组件卸载也是停止转发路径：冲刷 + 全量释放
  if (staleTimer != null) {
    clearInterval(staleTimer)
    staleTimer = null
  }
  if (ghostRaf != null) { cancelAnimationFrame(ghostRaf); ghostRaf = null }
  if (rippleTimer != null) { clearTimeout(rippleTimer); rippleTimer = null; ripple.value = null }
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
/* 居中地址栏（Tab 实时模式）：address-bar 本身是 flex:1 弹性区（承接旧 live-title 的弹簧
   角色，把右侧 chip/操作按钮顶到最右），胶囊在可用区内居中；右侧内容保持自然宽度，空间
   不足时胶囊收缩、URL 走省略号，绝不与按钮重叠（与真实浏览器 omnibox 同一响应式语义）。 */
.address-bar {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}
.addr-pill {
  display: flex;
  align-items: center;
  gap: 2px;
  width: min(460px, 100%);
  min-width: 0;
  height: 24px;
  padding: 0 4px 0 6px;
  background: #23232c;
  border: 1px solid #2c2c36;
  border-radius: 12px;
  transition: border-color 0.15s ease;
}
.addr-pill:hover {
  border-color: #3d3d4c;
}
.addr-url {
  flex: 1 1 auto;
  min-width: 0;
  padding: 0 4px;
  font-size: 12px;
  line-height: 1;
  color: #d6d6e0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  user-select: none;
}
.addr-url.is-placeholder {
  color: #6e6e80;
}
.addr-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 20px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: #a8a8b8;
  cursor: pointer;
}
.addr-icon-btn .el-icon {
  font-size: 13px;
}
.addr-icon-btn:hover:not(:disabled) {
  background: #2c2c36;
  color: #e6e6eb;
}
.addr-icon-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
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
/* 显示设置弹层（常开协作方案 2026-11-28）：两行档位 + 能力提示 */
.display-prefs {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.pref-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.pref-label {
  font-size: 12px;
  color: #a8a8b8;
  flex-shrink: 0;
}
.pref-row-stacked {
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
}
.pref-row-stacked :deep(.el-segmented) {
  width: 100%;
}
.pref-row-stacked :deep(.el-segmented__item) {
  flex: 1;
  padding: 0 4px;
}
.pref-hint {
  margin: 0;
  font-size: 11px;
  line-height: 1.4;
  color: #6e6e80;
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
  left: 0;
  top: 0;
  width: 2px;
  height: 16px;
  margin: 0;
  border: none;
  padding: 0;
  outline: none;
  resize: none;
  overflow: hidden;
  background: transparent;
  color: transparent;
  caret-color: transparent;
  z-index: 3;
  pointer-events: none;
}
.soft-input.touch-anchor {
  left: auto;
  top: auto;
  right: 8px;
  bottom: 8px;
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
