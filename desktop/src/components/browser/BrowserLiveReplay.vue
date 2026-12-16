<template>
  <div class="browser-replay">
    <!-- 场次列表态 -->
    <div v-if="!current" class="replay-list">
      <!-- initialLiveId 未命中（已被清理 / 不属于当前会话）：停留列表并说明，不静默失败 -->
      <div v-if="autoOpenMissed" class="replay-hint">未找到指定的回放场次（可能已被清理）</div>
      <div v-if="openError" class="replay-hint replay-error">{{ openError }}</div>
      <div v-if="!provider" class="replay-hint">
        {{ props.sessionId == null ? '尚未进入会话' : '当前端无法读取回放数据（LOCAL 会话仅在执行设备上可回看）' }}
      </div>
      <div v-else-if="loading" class="replay-hint">加载回放列表…</div>
      <!-- 失败态独立分支（审计问题 17）：此前 listFailed 只用于抑制误报，网络失败渲染成
           「暂无历史回放」+「让管理员开开关」引导——开关明明开着，纯误导 -->
      <div v-else-if="listFailed" class="replay-hint">
        {{ listError || '回放列表加载失败' }}
        <button type="button" class="retry-btn" @click="loadList">重试</button>
      </div>
      <template v-else-if="summaries.length === 0">
        <p class="replay-empty">暂无历史回放</p>
        <p class="replay-empty-sub">管理员开启「系统设置 → 浏览器直播 → 启用操作录制」后，此后的浏览器操作会自动录制</p>
      </template>
      <ul v-else class="replay-items">
        <li v-for="item in summaries" :key="item.liveId">
          <button type="button" class="replay-item" @click="openFromList(item)">
            <span class="item-title">
              {{ formatDateTime(item.startedAt) }}
              <!-- 未结算场次两态：会话正在直播 → 进行中；不在直播 → 崩溃/超时未结算才叫「未正常结束」 -->
              <span v-if="isReplayOngoing(item)" class="item-badge ongoing">进行中</span>
              <span v-else-if="item.endedAt == null" class="item-badge unsettled">未正常结束</span>
              <span v-if="item.truncated" class="item-badge truncated">已截断</span>
              <span v-if="item.archived" class="item-badge archived">已归档</span>
              <span v-if="item.storage === 'archive'" class="item-badge archive">归档</span>
            </span>
            <span class="item-meta">{{ formatDuration(item.durationMs) }} · {{ item.frameCount }} 帧 · {{ formatBytes(item.approxBytes) }}</span>
          </button>
        </li>
      </ul>
    </div>

    <!-- 播放态 -->
    <template v-else>
      <div class="replay-stage">
        <canvas ref="canvasRef" class="replay-canvas"></canvas>
        <div v-if="frames.length === 0" class="replay-hint overlay">该场无录制帧</div>
        <div v-else-if="frameError" class="replay-hint overlay">{{ frameError }}</div>
        <div v-else-if="frameMissing" class="replay-hint overlay">该帧数据不可用（可能已被清理）</div>
      </div>
      <div class="timeline-wrap">
        <!-- v-memo：bars 在播放期间是稳定引用，跳过逐 tick 的 O(N) 子树 diff（审计问题 22）；
             播放头是独立元素（原「高亮当前 bar」的 fill 依赖会把标量变化放大成全量重渲） -->
        <svg
          v-memo="[bars]"
          class="replay-timeline"
          :viewBox="`0 0 1000 28`"
          preserveAspectRatio="none"
          @pointerdown="onTimelinePointerDown"
          @pointermove="onTimelinePointerMove"
          @pointerup="onTimelinePointerUp"
          @pointerleave="onTimelineLeave"
        >
          <rect
            v-for="bar in bars"
            :key="bar.seq"
            :x="bar.x"
            :y="28 - bar.h"
            width="3"
            :height="bar.h"
            fill="#3a6ea5"
            :fill-opacity="bar.opacity"
          />
        </svg>
        <div v-if="playheadPct >= 0" class="replay-playhead" :style="{ left: `${playheadPct}%` }"></div>
        <div v-if="tooltip" class="timeline-tooltip" :style="{ left: `${tooltip.x}%` }">
          {{ tooltip.text }}
        </div>
      </div>
      <div class="replay-controls">
        <button class="ctl" type="button" aria-label="跳到开头" title="跳到开头" @click="seek(0)">⏮</button>
        <button class="ctl step-btn" type="button" aria-label="上一帧" title="上一帧" @click="step(-1)">◀</button>
        <button class="ctl play-btn" type="button" :aria-label="playing ? '暂停' : '播放'" :title="playing ? '暂停' : '播放'" @click="togglePlay">
          {{ playing ? '⏸' : '▶' }}
        </button>
        <button class="ctl step-btn" type="button" aria-label="下一帧" title="下一帧" @click="step(1)">▶</button>
        <button class="ctl" type="button" aria-label="跳到结尾" title="跳到结尾" @click="seek(frames.length - 1)">⏭</button>
        <button class="ctl speed-btn" type="button" :aria-label="`倍速 ${speed}x，点击切换`" :title="`倍速 ${speed}x，点击切换`" @click="cycleSpeed">{{ speed }}x</button>
        <span class="time-label">{{ timeLabel }}</span>
        <span v-if="current.manifest.truncated" class="item-badge truncated">已截断</span>
        <button class="ctl back-btn" type="button" @click="backToList">返回场次列表</button>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
/**
 * 浏览器直播回放（V202，技术方案 §5.2）：场次列表 + 帧级播放器。
 * 数据经 browserReplayProvider 双路分流（CLOUD axios / LOCAL 主进程 IPC）。
 * 播放按帧 ts 差推进（倍速），画面按帧索引驱动绘制——与直播的 base64 内容去重不同，
 * seek/step 直接指定目标索引，绘制完成回叫对账（索引落后才补画）。
 * 进度条和秒表跟播放头时间，画面静止、没有新帧时也连续前进。
 * 时间轴密度带 / 定位 / 推进的几何与逻辑抽在 utils/replayPlayer（纯函数，可单测）。
 */
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import type { Ref } from 'vue'
import type { ReplayFrameMeta, ReplaySummary, ReplayTimeline } from '@mao/contracts'
import { createBrowserReplayProvider, type BrowserReplayProvider } from '../../composables/browserReplayProvider'
import { useBrowserLiveStore } from '../../stores/browserLive'
import { httpStatusOf, matchInitialReplay } from '../../utils/browserReplayList'
import { formatDateTime } from '../../utils/datetime'
import { replayAdvanceIndex, replayBars, replayPlayheadPct, replaySeekForRatio, replayTimeLabel } from '../../utils/replayPlayer'

const props = defineProps<{
  sessionId: number | null
  /**
   * 初始场次（技术方案 2026-11-27 §6.4）：列表加载完成后按 liveId 命中即自动打开，
   * 避免用户点两次。调用方须按行传 :key（sessionId + liveId）——watch 在 sessionId/provider
   * 变化时会重置到列表态，自动打开逻辑要靠新实例重新武装，否则与重置竞争。
   */
  initialLiveId?: string
}>()

const executionMode = inject<Ref<string>>('executionMode', ref('CLOUD'))
const liveStore = useBrowserLiveStore()

/** 未结算场次是否正在进行：该会话当前直播中（录制实时落盘）；否则才是崩溃/超时未结算。 */
function isReplayOngoing(item: ReplaySummary): boolean {
  return item.endedAt == null
    && props.sessionId != null
    && liveStore.sessions[String(props.sessionId)]?.isLive === true
}
const provider = computed<BrowserReplayProvider | null>(() => {
  if (props.sessionId == null) return null
  return createBrowserReplayProvider(executionMode.value)
})

// ---------- 场次列表 ----------
const summaries = ref<ReplaySummary[]>([])
const loading = ref(false)
const current = ref<ReplayTimeline | null>(null)
/** initialLiveId 自动打开待执行（每次列表重置后重新武装，见 props 注释） */
const autoOpenPending = ref(false)
/** initialLiveId 未命中：停留列表态并提示 */
const autoOpenMissed = ref(false)
/** 列表加载失败：失败态由 provider / 列表提示承载，不谎称「场次不存在」 */
const listFailed = ref(false)
const listError = ref('')
const openError = ref('')

let listSeq = 0
async function loadList() {
  const seq = ++listSeq
  listFailed.value = false
  listError.value = ''
  openError.value = ''
  if (!provider.value || props.sessionId == null) {
    summaries.value = []
    return
  }
  loading.value = true
  try {
    const list = await provider.value.list(props.sessionId)
    // 请求序号守卫（审计问题 17）：sessionId/provider 快速切换时旧响应后落地会冲掉新结果
    //（同仓 BrowserReplaysView 有 loadSeq 口径，此处对齐）
    if (seq !== listSeq) return
    summaries.value = list
  } catch (error) {
    if (seq !== listSeq) return
    summaries.value = []
    listFailed.value = true
    listError.value = httpStatusOf(error) === 503 ? '归档暂不可用，请稍后重试' : '回放列表加载失败'
  } finally {
    if (seq === listSeq) loading.value = false
  }
  await maybeAutoOpen()
}

/** 列表落定后按 initialLiveId 自动打开：命中 → open；未命中/打开失败 → 停留列表并提示。 */
async function maybeAutoOpen() {
  if (!autoOpenPending.value) return
  autoOpenPending.value = false
  const target = matchInitialReplay(summaries.value, props.initialLiveId)
  if (!target) {
    autoOpenMissed.value = !listFailed.value
    return
  }
  if (!(await open(target))) autoOpenMissed.value = true
}

function formatDuration(ms: number | null): string {
  if (ms == null || ms < 0) return '时长未知'
  const total = Math.round(ms / 1000)
  if (total < 60) return `${total} 秒`
  return `${Math.floor(total / 60)} 分 ${total % 60} 秒`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

// ---------- 播放器 ----------
const frames = computed<ReplayFrameMeta[]>(() => current.value?.frames ?? [])
const currentIdx = ref(-1)
const playing = ref(false)
const speed = ref(1)
const canvasRef = ref<HTMLCanvasElement | null>(null)
const frameMissing = ref(false)
const frameError = ref('')

/** seq → JPEG 字节 | null（方案 2026-11-28 §6.4.4 全链路字节；拉取成功才缓存，失败不缓存避免瞬时故障被钉死）。 */
const frameCache = new Map<number, Uint8Array | null>()
/** in-flight 去重：tick 与预取并发时同一 seq 只发一次请求（评审 P2-6）。 */
const frameInFlight = new Map<number, Promise<Uint8Array | null>>()
const FRAME_CACHE_LIMIT = 50
/** 播放头绝对时间。必须是 ref：静止段 currentIdx 不变，界面靠它每个 tick 刷新进度和时间。 */
const playheadTs = ref(0)
let lastTickAt = 0
let tickTimer: ReturnType<typeof setInterval> | null = null
/** 期望绘制的帧索引：图像异步加载完成时若期望已变则丢弃（与直播 pendingImage 单飞同纪律） */
let drawTarget = -1
let pendingImage: HTMLImageElement | null = null

// 直播结束（true→false）重拉列表（审计问题 20）：「进行中」徽标的场此时已结算，
// endedAt / frameCount 需要刷新——不重拉的话徽标直接翻成「未正常结束」（崩溃/超时
// 语义）误导用户，新结算出的时长 / 帧数也全是旧值
watch(() => props.sessionId != null && liveStore.sessions[String(props.sessionId)]?.isLive === true, (now, prev) => {
  if (prev === true && now === false) void loadList()
})

// 场次列表装配 watch——刻意放在播放器状态声明之后：immediate 首跑同步调
// backToList()，其赋值涉及 currentIdx / frameCache / drawTarget / pendingImage 等
// let/const 绑定；watch 若写在声明之前，首跑即 TDZ ReferenceError（Vue 只把 watch
// 回调错误吞进 console，组件照常渲染但 loadList 永不执行 → 列表恒空
// 「暂无历史回放」），勿把它上移回列表状态区（2026-11-28 线上回放不可用根因）。
watch(() => [props.sessionId, provider.value] as const, () => {
  backToList()
  // 重置到列表态的同时重新武装自动打开：设置页按行 :key 挂载时新实例从初始值开始，
  // 同一实例内 sessionId/provider 变化也按新上下文再尝试一次（§6.4）
  autoOpenPending.value = !!props.initialLiveId
  autoOpenMissed.value = false
  void loadList()
}, { immediate: true })

function cachePut(seq: number, value: Uint8Array | null) {
  if (frameCache.size >= FRAME_CACHE_LIMIT && !frameCache.has(seq)) {
    const firstKey = frameCache.keys().next().value
    if (firstKey != null) frameCache.delete(firstKey)
  }
  frameCache.set(seq, value)
}

async function ensureFrame(seq: number): Promise<Uint8Array | null> {
  if (frameCache.has(seq)) return frameCache.get(seq) ?? null
  const inFlight = frameInFlight.get(seq)
  if (inFlight) return inFlight
  const pending = (async () => {
    try {
      if (!provider.value || current.value == null || props.sessionId == null) return null
      return await provider.value.frame(props.sessionId, current.value.manifest.liveId, seq)
    } catch (error) {
      // 503 必须保留为“归档暂不可用”，不能吞成普通缺帧；预取失败不覆盖当前帧提示。
      if (seq === frames.value[currentIdx.value]?.seq) {
        const status = httpStatusOf(error)
        frameError.value = status === 503
          ? '归档暂不可用，请稍后重试'
          : status === 404 ? '' : '该帧数据加载失败，请重试'
      }
      return null // 网络故障不缓存，下一轮 tick / 预取重试
    }
  })()
  frameInFlight.set(seq, pending)
  const jpegBytes = await pending
  frameInFlight.delete(seq)
  if (jpegBytes) cachePut(seq, jpegBytes)
  return jpegBytes
}

/** 绘制目标索引帧：加载完成回叫时对账，索引落后才补画（§5.2 适配点 1）。 */
async function drawAt(idx: number) {
  drawTarget = idx
  const frame = frames.value[idx]
  if (!frame) {
    if (canvasRef.value) {
      const ctx = canvasRef.value.getContext('2d')
      ctx?.clearRect(0, 0, canvasRef.value.width, canvasRef.value.height)
    }
    return
  }
  frameError.value = ''
  const jpegBytes = await ensureFrame(frame.seq)
  if (drawTarget !== idx || !canvasRef.value) return
  if (!jpegBytes) {
    frameMissing.value = frameError.value === ''
    return
  }
  frameMissing.value = false
  const img = new Image()
  pendingImage = img
  // 字节形态走 Blob object URL（方案 2026-11-28 §6.4.4），加载完成后立刻回收。
  // cast：TS 5.7 泛型 Uint8Array<ArrayBufferLike> 不入 BlobPart（共享缓冲守卫），此处缓冲私有
  const objectUrl = URL.createObjectURL(new Blob([jpegBytes as unknown as BlobPart], { type: 'image/jpeg' }))
  img.onload = () => {
    URL.revokeObjectURL(objectUrl)
    if (pendingImage !== img || !canvasRef.value) return
    const canvas = canvasRef.value
    canvas.width = img.naturalWidth || frame.width || canvas.clientWidth
    canvas.height = img.naturalHeight || frame.height || canvas.clientHeight
    canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height)
  }
  img.onerror = () => URL.revokeObjectURL(objectUrl)
  img.src = objectUrl
  // 预取前后各 2 帧，倍速播放靠预取平滑（§5.2 适配点 2）
  for (const offset of [-1, 1, -2, 2]) {
    const neighbor = frames.value[idx + offset]
    if (neighbor && !frameCache.has(neighbor.seq)) void ensureFrame(neighbor.seq)
  }
}

function seek(idx: number, playheadAt?: number) {
  if (frames.value.length === 0) return
  const target = Math.max(0, Math.min(frames.value.length - 1, idx))
  currentIdx.value = target
  // 时间轴点击/拖拽传入点击点时间：画面落就近帧，播放头停在点击处（静止段不被回吸到
  // 上一帧时间）；按钮步进/跳转不传，钉到目标帧时间
  playheadTs.value = playheadAt ?? frames.value[target].ts
  void drawAt(target)
}

function step(delta: number) {
  pause()
  seek(currentIdx.value + delta)
}

function togglePlay() {
  if (playing.value) {
    pause()
    return
  }
  if (currentIdx.value >= frames.value.length - 1) seek(0)
  playing.value = true
  lastTickAt = Date.now()
  tickTimer = setInterval(tick, 120)
}

function pause() {
  playing.value = false
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null }
}

function tick() {
  const now = Date.now()
  const list = frames.value
  if (list.length === 0) { pause(); return }
  playheadTs.value += (now - lastTickAt) * speed.value
  lastTickAt = now
  if (playheadTs.value >= list[list.length - 1].ts) {
    seek(list.length - 1)
    pause()
    return
  }
  const idx = replayAdvanceIndex(list, currentIdx.value, playheadTs.value)
  if (idx !== currentIdx.value) {
    currentIdx.value = idx
    void drawAt(idx)
  }
}

function cycleSpeed() {
  speed.value = speed.value === 1 ? 2 : speed.value === 2 ? 4 : 1
}

/** 时间轴密度带（几何在 utils/replayPlayer，可单测）。 */
const bars = computed(() => replayBars(frames.value))
/** 播放头（审计问题 22）：独立元素替代「高亮当前 bar」的 fill 依赖——后者把一个标量
 * 的变化放大为 O(N) 全量重渲。位置按播放头时间插值，-1 = 无可显示位置 */
const playheadPct = computed(() => replayPlayheadPct(frames.value, playheadTs.value))

// ---------- 时间轴交互：点击 / 拖拽定位 + hover 时间点 / pageUrl ----------
const tooltip = ref<{ x: number; text: string } | null>(null)
let dragging = false
let dragWasPlaying = false

/** 恢复推进（拖拽结束 / capture 丢失恢复）：与 togglePlay 的播放分支同参但不回绕到 0。 */
function resumePlayback() {
  if (playing.value) return
  playing.value = true
  lastTickAt = Date.now()
  tickTimer = setInterval(tick, 120)
}

function timelineRatio(e: PointerEvent | MouseEvent): number {
  const rect = (e.currentTarget as Element).getBoundingClientRect()
  return (e.clientX - rect.left) / Math.max(1, rect.width)
}

function onTimelinePointerDown(e: PointerEvent) {
  if (frames.value.length === 0) return
  dragging = true
  // 拖拽期间暂停推进（审计问题 19）：tick 每 120ms 前进 playheadTs，按住不动播放头
  // 持续漂走，松手定位失准；wasPlaying 在松手时恢复
  dragWasPlaying = playing.value
  pause()
  ;(e.currentTarget as Element).setPointerCapture?.(e.pointerId)
  seekLocal(replaySeekForRatio(frames.value, timelineRatio(e)))
}

/** 拖拽中的轻量定位：只更新索引与播放头，不触发 drawAt / 预取（审计问题 23）。 */
function seekLocal(target: { idx: number; playheadTs: number }) {
  if (frames.value.length === 0) return
  const idx = Math.max(0, Math.min(frames.value.length - 1, target.idx))
  currentIdx.value = idx
  // 播放头停在点击/拖拽位置而非就近帧的录制时间（静止段不被回吸），续播按播放头推进
  playheadTs.value = target.playheadTs
}

function onTimelinePointerMove(e: PointerEvent) {
  if (dragging && frames.value.length > 0) {
    // 拖拽中不发请求（审计问题 23）：每个经过的位置都 seek→drawAt+预取 4 帧，
    // 扫过 200 个位置 = 数百个整帧 JPEG 请求（且不取消），慢网拖死真正要播的帧、
    // frameCache 被中段帧挤出。松手才拉一次
    seekLocal(replaySeekForRatio(frames.value, timelineRatio(e)))
  }
  // hover 提示：时间点（悬停位置的时间，非就近帧录制时间）+ pageUrl（§5.2 时间轴承诺）
  const list = frames.value
  if (list.length === 0) return
  const target = replaySeekForRatio(list, timelineRatio(e))
  const frame = list[target.idx]
  if (!frame) { tooltip.value = null; return }
  tooltip.value = {
    x: Math.max(0, Math.min(100, timelineRatio(e) * 100)),
    text: `${formatDateTime(target.playheadTs).slice(11)} · ${frame.pageUrl}`,
  }
}

function onTimelinePointerUp(e: PointerEvent) {
  if (dragging) {
    // 松手才拉帧：此时索引已定，seek（含 drawAt + 预取）一次到位；播放头停在点击处
    const target = replaySeekForRatio(frames.value, timelineRatio(e))
    seek(target.idx, target.playheadTs)
    if (dragWasPlaying) resumePlayback()
  }
  dragging = false
  dragWasPlaying = false
  ;(e.currentTarget as Element).releasePointerCapture?.(e.pointerId)
}

function onTimelineLeave() {
  if (dragging) {
    // capture 丢失兜底（指针离开窗口）：恢复播放态，避免静默停在暂停
    if (dragWasPlaying) resumePlayback()
    dragging = false
    dragWasPlaying = false
  }
  tooltip.value = null
}

const timeLabel = computed(() => replayTimeLabel(frames.value, playheadTs.value))

/** 列表行点击（审计问题 21）：open 失败此前完全静默——无 loading / toast / 行内错误，
 * 用户以为点了没反应。自动打开路径有 autoOpenMissed 提示兜底，手动路径在这里补。 */
async function openFromList(item: ReplaySummary) {
  const ok = await open(item)
  if (!ok) ElMessage.error(openError.value || '回放场次数据加载失败')
}

/** 打开单场回放：404/503 分别提示；有效空时间轴进入播放态并显示“该场无录制帧”。 */
async function open(item: ReplaySummary): Promise<boolean> {
  if (!provider.value || props.sessionId == null) return false
  openError.value = ''
  let timeline: ReplayTimeline | null = null
  try {
    timeline = await provider.value.timeline(props.sessionId, item.liveId)
  } catch (error) {
    const status = httpStatusOf(error)
    openError.value = status === 404
      ? '该回放已被清理或不存在'
      : status === 503 ? '归档暂不可用，请稍后重试' : '回放场次数据加载失败'
    return false
  }
  if (!timeline) {
    openError.value = '该回放已被清理或不存在'
    return false
  }
  frameCache.clear()
  current.value = timeline
  seek(0)
  return true
}

function backToList() {
  pause()
  current.value = null
  currentIdx.value = -1
  drawTarget = -1
  frameCache.clear()
  frameMissing.value = false
  frameError.value = ''
  pendingImage = null
}

onBeforeUnmount(() => {
  pause()
  pendingImage = null
})
</script>

<style scoped>
.browser-replay {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  background: #101014;
  color: #e6e6eb;
  overflow: hidden;
  min-height: 0;
}
.replay-list {
  flex: 1;
  overflow-y: auto;
  padding: 16px;
}
.replay-hint {
  padding: 24px 12px;
  text-align: center;
  color: #6e6e80;
  font-size: 13px;
}
.replay-hint.overlay {
  position: absolute;
  bottom: 8px;
  left: 50%;
  transform: translateX(-50%);
  background: rgba(26, 26, 33, 0.9);
  border-radius: 6px;
  padding: 4px 10px;
  font-size: 11px;
}
.replay-empty {
  margin: 32px 0 6px;
  text-align: center;
  font-size: 14px;
  color: #9a9aae;
}
.replay-empty-sub {
  margin: 0;
  text-align: center;
  font-size: 11px;
  color: #6e6e80;
  max-width: 360px;
  margin-left: auto;
  margin-right: auto;
}
.replay-items {
  list-style: none;
  margin: 0 auto;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-width: 560px;
}
.replay-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
  padding: 10px 14px;
  background: #1a1a21;
  border: 1px solid #2c2c36;
  border-radius: 8px;
  color: #e6e6eb;
  cursor: pointer;
  text-align: left;
}
.replay-item:hover {
  border-color: #4da3ff;
}
.item-title {
  font-size: 13px;
  display: flex;
  align-items: center;
  gap: 6px;
}
.item-meta {
  font-size: 11px;
  color: #8a8a9c;
}
.item-badge {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 8px;
  flex: none;
}
.item-badge.unsettled {
  background: #4a3a20;
  color: #d9a441;
}
.item-badge.ongoing {
  background: rgba(103, 194, 58, 0.15);
  color: #67c23a;
}
.item-badge.truncated {
  background: #45323a;
  color: #d9848f;
}
.item-badge.archived {
  background: rgba(103, 194, 58, 0.15);
  color: #67c23a;
}
.item-badge.archive {
  background: rgba(77, 163, 255, 0.16);
  color: #4da3ff;
}
.replay-error {
  color: #d9848f;
}
.replay-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}
.replay-canvas {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
}
.timeline-wrap {
  position: relative;
  flex: none;
}
.replay-timeline {
  display: block;
  width: 100%;
  height: 28px;
  background: #16161c;
  cursor: pointer;
  touch-action: none;
}
.replay-playhead {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  background: #4da3ff;
  pointer-events: none;
}
.timeline-tooltip {
  position: absolute;
  bottom: 32px;
  transform: translateX(-50%);
  max-width: 60%;
  padding: 3px 8px;
  background: rgba(26, 26, 33, 0.95);
  border: 1px solid #2c2c36;
  border-radius: 6px;
  font-size: 11px;
  color: #c8c8d4;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  pointer-events: none;
}
.replay-controls {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  background: #1a1a21;
}
.ctl {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 28px;
  height: 26px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #c8c8d4;
  cursor: pointer;
  font-size: 13px;
  padding: 0 6px;
}
.ctl:hover {
  background: #2c2c36;
  color: #ffffff;
}
.play-btn {
  font-size: 16px;
}
.speed-btn {
  font-size: 11px;
  font-weight: 600;
  background: #2c2c36;
}
.time-label {
  font-size: 11px;
  color: #8a8a9c;
  font-variant-numeric: tabular-nums;
  margin-left: 4px;
}
.back-btn {
  margin-left: auto;
  font-size: 11px;
  color: #8a8a9c;
}
.back-btn:hover {
  color: #e6e6eb;
}
@media (max-width: 640px) {
  .step-btn {
    display: none;
  }
}
</style>
