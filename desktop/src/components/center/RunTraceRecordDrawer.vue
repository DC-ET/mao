<template>
  <div class="record-drawer-layer">
    <!-- 遮罩只挡面板内：抽屉的 sessionId 上下文严格属于轨迹面板自身 -->
    <div class="record-drawer-mask" @click="emit('close')" />
    <aside class="record-drawer" role="dialog" aria-modal="true" :aria-label="title">
      <header class="drawer-head">
        <div class="drawer-head-left">
          <button
            v-if="canBack"
            type="button"
            class="drawer-back"
            title="返回上一级详情（Esc）"
            aria-label="返回上一级详情"
            @click="emit('close')"
          >
            <svg viewBox="0 0 16 16" fill="none" class="head-svg" aria-hidden="true">
              <path d="M10 3.5L5.5 8L10 12.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <span>返回</span>
          </button>
          <span class="drawer-kind-pill" :class="`kind-${props.target.kind}`">{{ kindLabel }}</span>
          <span class="drawer-title">{{ title }}</span>
        </div>
        <button
          type="button"
          class="drawer-close"
          title="关闭（Esc）"
          aria-label="关闭详情抽屉"
          @click="emit('close')"
        >
          <svg viewBox="0 0 16 16" fill="none" class="head-svg" aria-hidden="true">
            <path d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
          </svg>
        </button>
      </header>

      <div v-if="loading" class="drawer-body drawer-state">加载中…</div>
      <div v-else-if="error" class="drawer-body drawer-state drawer-error">{{ error }}</div>
      <div v-else-if="record == null" class="drawer-body drawer-state">记录不存在或已删除</div>

      <!-- 工具记录：参数 / 结果 / 计时与元信息 / 请求构成 -->
      <template v-else-if="record.kind === 'tool'">
        <div v-if="record.data.toolName" class="drawer-subhead">
          <span class="subhead-name">{{ toolDisplayName(record.data.toolName) }}</span>
          <span class="subhead-code">{{ record.data.toolName }}</span>
        </div>
        <nav class="drawer-tabs">
          <button
            v-for="tab in TOOL_TABS"
            :key="tab"
            type="button"
            class="drawer-tab"
            :class="{ active: activeTab === tab }"
            @click="activeTab = tab"
          >{{ tab }}</button>
        </nav>
        <div class="drawer-body">
          <template v-if="activeTab === '参数'">
            <JsonText :raw="record.data.argumentsJson" empty-text="未找到该调用的参数（声明消息可能已被编辑截断）" />
          </template>
          <template v-else-if="activeTab === '结果'">
            <JsonText :raw="record.data.resultContent" empty-text="未找到该调用的结果（工具消息可能已被截断）" />
          </template>
          <template v-else-if="activeTab === '计时与元信息'">
            <CallMetaTable v-if="record.data.call != null" :call="record.data.call" />
            <div v-else class="drawer-state-box">未配对到模型调用记录</div>
          </template>
          <template v-else>
            <RunTraceCallPrompt v-if="record.data.call != null" :call="record.data.call" />
            <div v-else class="drawer-state-box">未配对到模型调用记录</div>
          </template>
        </div>
      </template>

      <!-- 消息记录：单页（主键直查，无窗口推导）。空态 VO 的 role 为 null → 整体不存在态 -->
      <template v-else-if="record.kind === 'message'">
        <div v-if="record.data.role == null" class="drawer-body drawer-state">记录不存在或已删除</div>
        <div v-else class="drawer-body">
          <div class="message-meta">
            <span class="message-role">{{ roleLabel }}</span>
            <span v-if="record.data.edited" class="message-edited" :title="`编辑于 ${record.data.updatedAt ?? '—'}`">已编辑</span>
            <span v-if="messageSummary.attachments != null" class="message-attachments">{{ messageSummary.attachments }}</span>
            <span v-if="record.data.tokenCount != null" class="message-tokens" title="消息 token 数">{{ formatTokensLabel(record.data.tokenCount) }}</span>
          </div>
          <!-- 多模态：合并文本分片为主展示，原始分片数组收进折叠详情 -->
          <template v-if="messageSummary.multimodal">
            <pre v-if="messageSummary.text !== ''" class="message-pre">{{ messageSummary.text }}</pre>
            <div v-else class="drawer-state-box">该消息无文本分片</div>
            <details class="message-raw">
              <summary class="message-raw-summary">多模态原文 JSON</summary>
              <div class="message-raw-body">
                <JsonText :raw="record.data.content" empty-text="无原文" />
              </div>
            </details>
          </template>
          <!-- 普通文本：合法 JSON（任务负载等）给格式化切换，纯文本原样 -->
          <JsonText v-else :raw="record.data.content" empty-text="该消息无正文内容" />
        </div>
      </template>

      <!-- 轮次记录：回复 / 工具 / 计时与元信息 / 请求构成 -->
      <template v-else-if="record.data.call != null">
        <div class="drawer-subhead">
          <span class="subhead-name">{{ record.data.call.modelName ?? '未知模型' }}</span>
          <span v-if="record.data.call.provider" class="subhead-code">{{ record.data.call.provider }}</span>
          <span class="subhead-stat">{{ formatMs(record.data.call.durationMs) }}</span>
        </div>
        <nav class="drawer-tabs">
          <button
            v-for="tab in CALL_TABS"
            :key="tab"
            type="button"
            class="drawer-tab"
            :class="{ active: activeTab === tab }"
            @click="activeTab = tab"
          >{{ tab }}</button>
        </nav>
        <div class="drawer-body">
          <template v-if="activeTab === '回复'">
            <RunTraceRecordReply v-if="record.data.messages.length > 0" :messages="record.data.messages" />
            <div v-else class="drawer-state-box">{{ replyEmptyText }}</div>
          </template>
          <template v-else-if="activeTab === '工具'">
            <div v-if="record.data.tools.length > 0" class="round-tools">
              <div class="round-tools-label">本轮工具（{{ record.data.tools.length }}）</div>
              <button
                v-for="tool in record.data.tools"
                :key="tool.toolCallId"
                type="button"
                class="round-tool-row"
                @click="emit('open-tool', tool.toolCallId)"
              >
                <div class="round-tool-info">
                  <span class="round-tool-name">{{ toolDisplayName(tool.name) }}</span>
                  <span v-if="tool.target" class="round-tool-target" :title="tool.target">{{ tool.target }}</span>
                </div>
                <svg viewBox="0 0 16 16" fill="none" class="round-tool-arrow" aria-hidden="true">
                  <path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </button>
            </div>
            <div v-else class="drawer-state-box">本轮没有工具调用</div>
          </template>
          <template v-else-if="activeTab === '计时与元信息'">
            <CallMetaTable :call="record.data.call" />
          </template>
          <template v-else>
            <RunTraceCallPrompt :call="record.data.call" />
          </template>
        </div>
      </template>

      <!-- 轮次记录但调用行不存在（空态 VO）：不渲染 tab，给整体空态 -->
      <div v-else class="drawer-body drawer-state">未找到该轮次的模型调用记录</div>
    </aside>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { api } from '../../api'
import { useSessionStore } from '../../stores/session'
import { getToolDisplayName } from '../../utils/toolDisplay'
import { messageContentSummary } from '../../utils/trace-display'
import type { TraceDrawerTarget, TraceLoadedRecord } from '../../types/trace'
import JsonText from './RunTraceRecordJsonText.vue'
import CallMetaTable from './RunTraceCallMetaTable.vue'
import RunTraceCallPrompt from './RunTraceCallPrompt.vue'
import RunTraceRecordReply from './RunTraceRecordReply.vue'

/**
 * 记录详情抽屉（技术方案 2026-10-22-run-trace-deep-dive §5.6 与
 * 2026-10-25-run-trace-content-and-prompt §5.6）。
 *
 * 面板内 position: absolute 的自绘抽屉，不用 el-drawer——后者默认 append-to-body，
 * 会挂到全局 body 下，正是「轨迹 Tab 打开时边栏会话错配」类问题的温床。
 * 数据按需拉取并进 session store 的 traceRecords（按 sessionId + key 分桶），
 * 已缓存的记录再点直接展开，不重复请求。
 *
 * tab 结构：工具记录 = 参数 / 结果 / 计时与元信息 / 请求构成；
 * 轮次记录 = 回复（默认）/ 工具 / 计时与元信息 / 请求构成；
 * 消息记录 = 单页。轮次记录的 call 行不存在（空态 VO）时不渲染 tab。
 */

const props = defineProps<{
  sessionId: string
  target: TraceDrawerTarget
  /** 抽屉栈深度 > 1（例如从轮次详情下钻到工具详情）时展示返回按钮 */
  canBack?: boolean
}>()

const emit = defineEmits<{
  close: []
  /** 轮次抽屉内点工具行：父组件切 key 重新拉取 */
  'open-tool': [toolCallId: string]
}>()

const TOOL_TABS = ['参数', '结果', '计时与元信息', '请求构成'] as const
const CALL_TABS = ['回复', '工具', '计时与元信息', '请求构成'] as const

const sessionStore = useSessionStore()
const activeTab = ref<string>(defaultTab())

const loading = ref(false)
const error = ref('')

function defaultTab(): string {
  return props.target.kind === 'tool' ? '参数' : '回复'
}

const recordKey = computed(() => {
  if (props.target.kind === 'tool') return `tool:${props.target.toolCallId}`
  if (props.target.kind === 'call') return `call:${props.target.llmCallId}`
  return `message:${props.target.messageId}`
})

const kindLabel = computed(() => {
  if (props.target.kind === 'tool') return '工具'
  if (props.target.kind === 'call') return '轮次'
  return '消息'
})

const title = computed(() => {
  if (props.target.kind === 'tool') return '工具调用详情'
  if (props.target.kind === 'call') return `轮次详情 #${props.target.llmCallId}`
  return '消息详情'
})

const record = ref<TraceLoadedRecord | null>(null)
/** 请求序号：快速连续切换 target（缓存未命中要发请求）时，只认最后一次的结果 */
let loadSeq = 0

async function load() {
  const seq = ++loadSeq
  const key = recordKey.value
  const cached = sessionStore.getTraceRecord(props.sessionId, key)
  if (cached != null) {
    // 同步路径也要收尾 loading：watch 触发时 loading 已被置 true，
    // 缓存命中若直接从 try 前 return，会把「加载中…」永久留在抽屉里。
    if (seq === loadSeq) {
      record.value = cached
      loading.value = false
    }
    return
  }
  loading.value = true
  error.value = ''
  try {
    const url = props.target.kind === 'tool'
      ? `/sessions/${props.sessionId}/trace/records/tool/${encodeURIComponent(props.target.toolCallId)}`
      : props.target.kind === 'call'
        ? `/sessions/${props.sessionId}/trace/records/call/${props.target.llmCallId}`
        : `/sessions/${props.sessionId}/trace/records/message/${props.target.messageId}`
    const { data } = await api.get(url)
    // target 已切走：丢弃过期响应，不清 loading（新一轮 load 自己会管）
    if (seq !== loadSeq) return
    const loaded: TraceLoadedRecord = props.target.kind === 'tool'
      ? { kind: 'tool', data: data as Extract<TraceLoadedRecord, { kind: 'tool' }>['data'] }
      : props.target.kind === 'call'
        ? { kind: 'call', data: data as Extract<TraceLoadedRecord, { kind: 'call' }>['data'] }
        : { kind: 'message', data: data as Extract<TraceLoadedRecord, { kind: 'message' }>['data'] }
    sessionStore.setTraceRecord(props.sessionId, key, loaded)
    record.value = loaded
  } catch {
    if (seq !== loadSeq) return
    // 拦截器已提示；这里给出抽屉内的可读状态，不留空白面板
    error.value = '加载失败，请重试'
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

onMounted(() => {
  void load()
  // Esc 关闭：与遮罩 / × 三种方式都生效（抽屉是排障视图，不该卡住用户）
  window.addEventListener('keydown', onKeydown)
})

onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
})

// target 切换（含跨 kind：轮次抽屉点工具行 / 主面板从 run 预览切进来）：
// 实例被复用（v-if 是 null → 非 null，onMounted 不会再跑），必须 watch 重载并
// 把 tab 重置到新 kind 的默认页，否则「轮次详情」标题配着「参数」tab 的内容。
watch(recordKey, () => {
  record.value = null
  error.value = ''
  activeTab.value = defaultTab()
  void load()
})

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.stopPropagation()
    emit('close')
  }
}

function toolDisplayName(name: string): string {
  return getToolDisplayName(name)
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
}

/* ===== 消息抽屉展示 ===== */

const messageSummary = computed(() =>
  record.value?.kind === 'message'
    ? messageContentSummary(record.value.data.content)
    : { text: '', attachments: null, multimodal: false },
)

const roleLabel = computed(() => {
  if (record.value?.kind !== 'message') return ''
  const role = record.value.data.role
  if (role === 'USER') return '用户消息'
  if (role === 'ASSISTANT') return '助手消息'
  if (role === 'TOOL') return '工具消息'
  if (role === 'SYSTEM') return '系统消息'
  return role != null && role !== '' ? role : '未知来源'
})

function formatTokensLabel(tokens: number): string {
  return `${tokens.toLocaleString('zh-CN')} tok`
}

/* ===== 轮次抽屉空态区分 ===== */

/** 回复 tab 空态：调用行缺时间戳 → 无法定位；有时间戳但没有落库回复 → 未落库 /
 *  编辑重发清理（editMessageAndTruncate 软删旧 run 的回复，编辑前段轮次仍可点进抽屉）/
 *  执行中断。窗口查询查不到软删行，三种原因前端不可区分，文案如实合并。 */
const replyEmptyText = computed(() => {
  if (record.value?.kind !== 'call') return ''
  if (record.value.data.call?.createdAt == null) return '该轮回复暂无法定位（本轮调用缺少时间戳）'
  return '该轮回复不可见（未落库 / 被编辑重发清理 / 执行中断）'
})
</script>

<style scoped>
.record-drawer-layer {
  position: absolute;
  inset: 0;
  z-index: 20;
}

.record-drawer-mask {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.22);
  backdrop-filter: blur(1.5px);
  animation: mask-fade-in 0.16s ease-out;
}

@keyframes mask-fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

.record-drawer {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: clamp(440px, 56%, 720px);
  max-width: 92%;
  display: flex;
  flex-direction: column;
  background: var(--panel-surface);
  border-left: 1px solid var(--panel-line);
  box-shadow: -8px 0 32px rgba(0, 0, 0, 0.12);
  animation: drawer-slide-in 0.2s var(--aw-ease-panel);
}

@keyframes drawer-slide-in {
  from {
    opacity: 0.6;
    transform: translateX(18px);
  }
  to {
    opacity: 1;
    transform: translateX(0);
  }
}

.drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--panel-line);
  flex-shrink: 0;
}

.drawer-head-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.drawer-back {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 24px;
  padding: 0 8px 0 5px;
  border: 1px solid var(--panel-line);
  border-radius: 6px;
  background: var(--panel-surface-subtle);
  color: var(--panel-ink-2);
  font-size: 11.5px;
  font-family: var(--aw-font-text);
  cursor: pointer;
  flex-shrink: 0;
  transition: color 0.14s, border-color 0.14s, background 0.14s;
}

.drawer-back:hover {
  color: var(--aw-primary);
  border-color: var(--aw-primary-line);
  background: var(--aw-primary-soft);
}

.drawer-kind-pill {
  flex-shrink: 0;
  font-size: 11px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 5px;
  line-height: 1.4;
}

.drawer-kind-pill.kind-call {
  color: var(--aw-primary);
  background: var(--aw-primary-soft);
}

.drawer-kind-pill.kind-tool {
  color: var(--ft-code);
  background: rgba(13, 148, 136, 0.10);
}

.drawer-kind-pill.kind-message {
  color: var(--panel-violet);
  background: var(--panel-violet-soft);
}

.drawer-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--panel-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.drawer-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: none;
  background: transparent;
  color: var(--panel-muted);
  cursor: pointer;
  border-radius: 6px;
  flex-shrink: 0;
  transition: color 0.14s, background 0.14s;
}

.drawer-close:hover {
  color: var(--panel-ink);
  background: var(--panel-hover);
}

.head-svg {
  width: 14px;
  height: 14px;
}

.drawer-subhead {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 16px;
  background: var(--panel-surface-subtle);
  border-bottom: 1px solid var(--panel-line);
  flex-shrink: 0;
}

.subhead-name {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--panel-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.subhead-code {
  font-size: 11px;
  font-family: var(--aw-font-mono);
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--panel-bg);
  color: var(--panel-muted);
  flex-shrink: 0;
}

.subhead-stat {
  margin-left: auto;
  font-size: 11.5px;
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--panel-muted);
  flex-shrink: 0;
}

.drawer-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0 16px;
  border-bottom: 1px solid var(--panel-line);
  background: var(--panel-surface);
  flex-shrink: 0;
}

.drawer-tab {
  position: relative;
  font-size: 12.5px;
  font-family: var(--aw-font-text);
  font-weight: 500;
  padding: 9px 10px;
  border: none;
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
  background: transparent;
  color: var(--panel-muted);
  cursor: pointer;
  transition: color 0.14s, border-color 0.14s;
}

.drawer-tab:hover {
  color: var(--panel-ink);
}

.drawer-tab.active {
  color: var(--aw-primary);
  border-bottom-color: var(--aw-primary);
}

.drawer-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 16px;
  font-size: 12.5px;
}

.drawer-state {
  color: var(--panel-muted);
  padding: 36px 16px;
  text-align: center;
}

.drawer-state-box {
  color: var(--panel-muted);
  font-size: 12.5px;
  padding: 24px 12px;
  text-align: center;
  background: var(--panel-surface-subtle);
  border: 1px dashed var(--panel-line);
  border-radius: 8px;
}

.drawer-error {
  color: var(--panel-red);
}

/* ===== 消息抽屉 ===== */
.message-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 12px;
  border-radius: 8px;
  background: var(--panel-surface-subtle);
  border: 1px solid var(--panel-line);
  margin-bottom: 12px;
}

.message-role {
  font-size: 12px;
  font-weight: 600;
  color: var(--panel-ink);
}

.message-edited {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: var(--aw-radius-pill);
  color: var(--panel-amber);
  background: var(--panel-amber-soft);
}

.message-attachments {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: var(--aw-radius-pill);
  color: var(--aw-primary);
  background: var(--aw-primary-soft);
}

.message-tokens {
  font-size: 11.5px;
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--panel-muted);
  margin-left: auto;
}

.message-pre {
  margin: 0;
  padding: 12px 14px;
  border: 1px solid var(--panel-line);
  border-radius: 8px;
  background: var(--panel-surface-subtle);
  font-family: var(--aw-font-text);
  font-size: 13px;
  line-height: 1.7;
  color: var(--panel-ink);
  white-space: pre-wrap;
  word-break: break-word;
}

.message-raw {
  margin-top: 12px;
}

.message-raw-summary {
  font-size: 12px;
  color: var(--panel-muted);
  cursor: pointer;
  user-select: none;
  padding: 4px 0;
}

.message-raw-summary:hover {
  color: var(--panel-ink);
}

.message-raw-body {
  margin-top: 8px;
}

/* ===== 轮次抽屉：工具列表 ===== */
.round-tools {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.round-tools-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--panel-muted);
}

.round-tool-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  padding: 10px 12px;
  border: 1px solid var(--panel-line);
  border-radius: 8px;
  background: var(--panel-surface-subtle);
  cursor: pointer;
  text-align: left;
  font-family: var(--aw-font-text);
  transition: border-color 0.14s, background 0.14s, transform 0.14s;
}

.round-tool-row:hover {
  border-color: var(--aw-primary-line);
  background: var(--aw-primary-soft);
}

.round-tool-info {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1;
}

.round-tool-name {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--panel-ink);
}

.round-tool-row:hover .round-tool-name {
  color: var(--aw-primary);
}

.round-tool-target {
  font-family: var(--aw-font-mono);
  font-size: 11.5px;
  color: var(--panel-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.round-tool-arrow {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  color: var(--panel-muted-light);
  transition: transform 0.14s, color 0.14s;
}

.round-tool-row:hover .round-tool-arrow {
  color: var(--aw-primary);
  transform: translateX(2px);
}

/* Dark mode */
[data-theme="dark"] .record-drawer {
  box-shadow: -8px 0 32px rgba(0, 0, 0, 0.48);
}

[data-theme="dark"] .record-drawer-mask {
  background: rgba(0, 0, 0, 0.48);
}

[data-theme="dark"] .drawer-kind-pill.kind-tool {
  background: rgba(45, 212, 191, 0.14);
}
</style>
