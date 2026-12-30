<template>
  <div class="tool-call-card" :class="[`status-${toolCall.status}`, { standalone }]">
    <div
      class="tool-header"
      role="button"
      :tabindex="hasExpandableBody ? 0 : -1"
      :aria-label="`${displaySummary}，${statusLabel}`"
      @click="toggleExpand"
      @keydown.enter.prevent="toggleExpand"
      @keydown.space.prevent="toggleExpand"
    >
      <div class="tool-info">
        <el-icon v-if="standalone" class="tool-icon" :size="14" aria-hidden="true"><component :is="toolIcon" /></el-icon>
        <span class="tool-summary" :title="displaySummary">{{ displaySummary }}</span>
      </div>
      <div class="tool-status">
        <button
          v-if="isDelegate && childSessionId && !hideProcess"
          type="button"
          class="view-subagent-btn"
          title="查看子代理过程"
          @click.stop="openSubagentProcess"
        >
          查看过程
        </button>
        <el-tooltip v-if="approvalBadge" :content="approvalBadge.tooltip" placement="top">
          <span class="approval-badge" :class="approvalBadge.kind" role="img" :aria-label="approvalBadge.label" @click.stop>
            <el-icon :size="14" aria-hidden="true"><component :is="approvalBadge.icon" /></el-icon>
          </span>
        </el-tooltip>
        <el-tooltip v-if="toolCall.resultTruncated" :content="TRUNCATED_TOOLTIP" placement="top">
          <span class="truncated-badge" role="img" aria-label="输出已截断" @click.stop>
            <el-icon :size="14" aria-hidden="true"><Scissor /></el-icon>
          </span>
        </el-tooltip>
        <ToolCallElapsed v-if="(toolCall.status === 'running' || toolCall.status === 'pending') && toolCall.startedAtMs != null" :started-at-ms="toolCall.startedAtMs" />
        <el-icon v-if="toolCall.status === 'running'" class="status-icon running" :aria-label="statusLabel"><Loading /></el-icon>
        <el-icon v-else-if="toolCall.status === 'pending'" class="status-icon pending" :aria-label="statusLabel"><Clock /></el-icon>
        <el-icon v-else-if="toolCall.status === 'success'" class="status-icon success" :aria-label="statusLabel"><Select /></el-icon>
        <el-icon v-else-if="toolCall.status === 'error'" class="status-icon error" :aria-label="statusLabel"><CloseBold /></el-icon>
        <el-icon v-if="hasExpandableBody" class="expand-icon" :class="{ expanded: isExpanded }" aria-hidden="true"><ArrowDown /></el-icon>
      </div>
    </div>

    <div v-if="isExpanded && hasExpandableBody" class="tool-body">
      <template v-if="richView">
        <span v-if="richFilePath" class="tool-path-row" :title="richFilePath">{{ richFilePath }}</span>
        <ToolRichView :view="richView" @open-file="emit('open-file', $event)" />
        <div class="diff-footer-row">
          <span v-if="richBadge" class="exit-badge" :class="richBadge.ok ? 'ok' : 'fail'">{{ richBadge.text }}</span>
          <span v-if="richSummary" class="edit-summary">{{ richSummary }}</span>
          <button type="button" class="expand-result-btn" @click="showRawIo = !showRawIo">
            {{ showRawIo ? '收起原始输入输出' : '查看原始输入输出' }}
          </button>
        </div>
        <template v-if="showRawIo">
          <div class="result-label">输入</div>
          <div class="code-block-wrapper">
            <pre class="result-content"><code>{{ formattedInput }}</code></pre>
            <button type="button" class="copy-btn" title="复制输入" aria-label="复制输入" @click="copyText(formattedInput)">
              <el-icon :size="14"><CopyDocument /></el-icon>
            </button>
          </div>
          <div class="result-label">输出</div>
          <div v-if="displayResultText" class="code-block-wrapper">
            <pre class="result-content"><code>{{ displayResultText }}</code></pre>
            <button type="button" class="copy-btn" title="复制完整输出" aria-label="复制完整输出" @click="copyText(fullResultText)">
              <el-icon :size="14"><CopyDocument /></el-icon>
            </button>
          </div>
          <div v-if="isResultTruncated" class="result-expand-row">
            <button type="button" class="expand-result-btn" @click="showFullResult = !showFullResult">
              {{ showFullResult ? '收起完整输出' : '展开完整输出' }}
            </button>
          </div>
        </template>
      </template>

      <template v-else>
        <div v-if="formattedInput" class="tool-result">
          <div class="result-label">输入</div>
          <div class="code-block-wrapper">
            <pre class="result-content"><code>{{ formattedInput }}</code></pre>
            <button type="button" class="copy-btn" title="复制输入" aria-label="复制输入" @click="copyText(formattedInput)">
              <el-icon :size="14"><CopyDocument /></el-icon>
            </button>
          </div>
        </div>
        <div v-if="toolCall.result || imagePreviewUrl || loadingImage" class="tool-result">
          <div class="result-label">输出</div>
          <div v-if="tableView" class="result-view-switch" role="group" aria-label="结果视图切换">
            <button type="button" class="view-switch-btn" :class="{ active: resultView === 'table' }" :aria-pressed="resultView === 'table'" @click="resultView = 'table'">表格</button>
            <button type="button" class="view-switch-btn" :class="{ active: resultView === 'text' }" :aria-pressed="resultView === 'text'" @click="resultView = 'text'">原文</button>
          </div>
          <el-image
            v-if="imagePreviewUrl"
            :src="imagePreviewUrl"
            :preview-src-list="[imagePreviewUrl]"
            :initial-index="0"
            fit="contain"
            class="image-preview"
            :preview-teleported="true"
            @click.stop
          />
          <div v-else-if="loadingImage" class="image-loading">图片加载中…</div>
          <ToolResultTable v-if="resultView === 'table' && tableView" :rows="tableView" />
          <div v-if="displayResultText" v-show="!(resultView === 'table' && tableView)" class="code-block-wrapper">
            <pre class="result-content"><code>{{ displayResultText }}</code></pre>
            <button type="button" class="copy-btn" title="复制完整输出" aria-label="复制完整输出" @click="copyText(fullResultText)">
              <el-icon :size="14"><CopyDocument /></el-icon>
            </button>
          </div>
          <div v-if="isResultTruncated" v-show="!(resultView === 'table' && tableView)" class="result-expand-row">
            <button type="button" class="expand-result-btn" @click="showFullResult = !showFullResult">
              {{ showFullResult ? '收起完整输出' : '展开完整输出' }}
            </button>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch, type Component } from 'vue'
import { api } from '../../../api'
import { ElMessage } from 'element-plus'
import {
  ArrowDown,
  Avatar,
  CircleClose,
  Clock,
  CloseBold,
  CopyDocument,
  Document,
  Loading,
  MagicStick,
  Scissor,
  Select,
  Unlock,
} from '@element-plus/icons-vue'
import type { ToolCall } from '../types/chat'
import { copyText as copyToClipboard } from '../utils/clipboard'
import { getToolIcon } from '../utils/toolIcons'
import { tryParseTable } from '../utils/tool-result-table'
import { buildToolRichView, toolRichViewSummary } from '../utils/toolRichView'
import { toolCallLabel } from '../utils/toolDisplay'
import ToolCallElapsed from './ToolCallElapsed.vue'
import ToolRichView from './ToolRichView.vue'
import ToolResultTable from './ToolResultTable.vue'

const props = withDefaults(defineProps<{
  toolCall: ToolCall
  standalone?: boolean
  hideProcess?: boolean
}>(), {
  standalone: false,
  hideProcess: false,
})

const emit = defineEmits<{
  (event: 'open-subagent', payload: { childSessionId: number; title?: string }): void
  (event: 'open-file', path: string): void
}>()

const TRUNCATED_TOOLTIP = '输出已截断：超出工具自身的输出上限，此处展示的是截断后的内容'
const isExpanded = ref(false)
const showRawIo = ref(false)
const showFullResult = ref(false)
const resultView = ref<'text' | 'table'>('text')

const displaySummary = computed(() => toolCallLabel(props.toolCall))
const toolIcon = computed(() => getToolIcon(props.toolCall.name, props.toolCall.input))
const statusLabel = computed(() => ({
  pending: '等待执行',
  running: '执行中',
  success: '执行成功',
  error: '执行失败',
}[props.toolCall.status]))

const approvalBadge = computed<{ kind: string; label: string; icon: Component; tooltip: string } | null>(() => {
  const mark = props.toolCall.approvalMark
  if (!mark) return null
  const spec: { kind: string; label: string; icon: Component } = mark.mode === 'jev'
    ? { kind: 'jev', label: '低风险放行', icon: MagicStick }
    : mark.mode === 'rule'
      ? { kind: 'rule', label: '规则放行', icon: Document }
      : mark.mode === 'yolo'
        ? { kind: 'yolo', label: '自动放行', icon: Unlock }
        : mark.approved
          ? { kind: 'approved', label: 'AI 已批准', icon: Avatar }
          : { kind: 'denied', label: 'AI 已拒绝', icon: CircleClose }
  const reason = mark.reason?.trim()
  const rule = mark.ruleId != null ? `规则 #${mark.ruleId}` : ''
  const tooltip = [spec.label, rule, reason].filter(Boolean).join('：')
  return { ...spec, tooltip }
})

const isDelegate = computed(() => ['delegate', 'delegate_followup', 'spawn_subagent', 'subagent_followup'].includes(props.toolCall.name))
const childSessionId = computed(() => {
  for (const source of [props.toolCall.result, props.toolCall.input]) {
    if (!source) continue
    try {
      const node = typeof source === 'string' ? JSON.parse(source) : source
      const raw = node?.child_session_id ?? node?.childSessionId
      const id = Number(raw)
      if (Number.isFinite(id) && id > 0) return id
    } catch {
      // 非 JSON 结果没有 childSessionId
    }
  }
  return null
})

function openSubagentProcess() {
  const id = childSessionId.value
  if (!id) return
  const task = props.toolCall.input?.task
  const title = typeof task === 'string' && task ? `子代理: ${task.slice(0, 40)}` : '子代理'
  emit('open-subagent', { childSessionId: id, title })
}

const formattedInput = computed(() => {
  if (!props.toolCall.input) return ''
  try { return JSON.stringify(props.toolCall.input, null, 2) } catch { return '' }
})

/** 旧载荷仍可能内联 base64；compact 列表只带附件定位信息，展开时才按需取图。 */
const inlineImageUrl = computed(() => {
  if (props.toolCall.preview?.data_uri) return props.toolCall.preview.data_uri
  try {
    const node = JSON.parse(props.toolCall.result || '')
    if (node?.media_type === 'image' && typeof node.data_uri === 'string') return node.data_uri
  } catch {
    // 非 JSON 结果
  }
  return ''
})

const remoteLocator = computed(() => {
  const preview = props.toolCall.preview
  if (!preview || preview.data_uri != null || preview.sessionId == null || preview.messageId == null) return ''
  return `${preview.sessionId}/${preview.messageId}/${preview.attachmentIndex ?? 0}`
})
const hasRemoteImage = computed(() => remoteLocator.value !== '')

const loadingImage = ref(false)
const remoteImageUrl = ref('')
const imagePreviewUrl = computed(() => inlineImageUrl.value || remoteImageUrl.value)
let imageRequestToken = 0
let loadedRemoteLocator = ''

function revokeRemoteImage() {
  if (remoteImageUrl.value) URL.revokeObjectURL(remoteImageUrl.value)
  remoteImageUrl.value = ''
  loadedRemoteLocator = ''
}

async function loadRemoteImage() {
  const locator = remoteLocator.value
  if (!locator || inlineImageUrl.value || remoteImageUrl.value || loadingImage.value) return
  const [sessionId, messageId, index] = locator.split('/')
  const token = ++imageRequestToken
  loadingImage.value = true
  try {
    const response = await api.get(
      `/admin/sessions/${sessionId}/messages/${messageId}/attachments/${index}`,
      { responseType: 'blob', skipErrorToast: true },
    )
    const blob = (response as { data?: Blob }).data
    if (token === imageRequestToken && blob != null && blob.type.startsWith('image/')) {
      remoteImageUrl.value = URL.createObjectURL(blob)
      loadedRemoteLocator = locator
    }
  } catch {
    // 老会话附件缺失时静默降级
  } finally {
    if (token === imageRequestToken) loadingImage.value = false
  }
}

watch([isExpanded, remoteLocator, inlineImageUrl], () => {
  if (inlineImageUrl.value || !remoteLocator.value || remoteLocator.value !== loadedRemoteLocator) revokeRemoteImage()
  if (isExpanded.value) void loadRemoteImage()
}, { immediate: true })

onBeforeUnmount(() => {
  imageRequestToken++
  revokeRemoteImage()
})

const richView = computed(() => buildToolRichView(props.toolCall, !!(imagePreviewUrl.value || hasRemoteImage.value)))
const richFilePath = computed(() => {
  const view = richView.value
  return view && 'path' in view ? view.path : ''
})
const richSummary = computed(() => toolRichViewSummary(richView.value))
const richBadge = computed(() =>
  richView.value?.kind === 'shell' || richView.value?.kind === 'shell-await'
    ? richView.value.badge
    : null,
)

const fullResultText = computed(() => {
  if (imagePreviewUrl.value || hasRemoteImage.value) {
    try {
      const node = JSON.parse(props.toolCall.result || '')
      if (typeof node?.content === 'string') return node.content
    } catch {
      // 非 JSON 图片结果直接展示原文
    }
  }
  return props.toolCall.result || ''
})
const isResultTruncated = computed(() => fullResultText.value.length > 4000)
const displayResultText = computed(() => isResultTruncated.value && !showFullResult.value
  ? `${fullResultText.value.slice(0, 4000)}\n…（输出已截断）`
  : fullResultText.value)

const tableView = computed(() => {
  if (richView.value || imagePreviewUrl.value || hasRemoteImage.value) return null
  return tryParseTable(props.toolCall.result || '')
})

const hasExpandableBody = computed(() => !!(
  formattedInput.value
  || props.toolCall.result
  || imagePreviewUrl.value
  || hasRemoteImage.value
  || richView.value
))

watch(() => props.toolCall.id, () => {
  isExpanded.value = false
  showRawIo.value = false
  showFullResult.value = false
  resultView.value = 'text'
})

async function copyText(text: string) {
  if (await copyToClipboard(text)) ElMessage.success('已复制')
  else ElMessage.error('复制失败，请手动选择文本复制')
}

function toggleExpand() {
  if (hasExpandableBody.value) isExpanded.value = !isExpanded.value
}
</script>

<style scoped>
.tool-call-card { min-width: 0; padding: 2px 5px; overflow: hidden; }
.tool-call-card.standalone { margin-top: 2px; padding: 0; }
.tool-header { display: flex; align-items: center; justify-content: space-between; min-width: 0; padding: 2px 0; border-radius: 4px; cursor: pointer; user-select: none; transition: background 0.15s; }
.tool-header:hover { background: var(--el-fill-color-light); }
.tool-call-card.standalone .tool-header { padding: 5px; }
.tool-info { display: flex; flex: 1; align-items: center; gap: 8px; min-width: 0; margin-right: 5px; }
.tool-icon { display: inline-flex; flex-shrink: 0; color: var(--el-text-color-secondary); }
.tool-summary { overflow: hidden; color: var(--el-text-color-secondary); font-size: 13px; text-overflow: ellipsis; white-space: nowrap; }
.tool-status { display: flex; flex-shrink: 0; align-items: center; gap: 6px; }
.view-subagent-btn { height: 24px; padding: 0 8px; border: 1px solid var(--el-border-color); border-radius: 4px; background: transparent; color: var(--el-color-primary); font-size: 12px; line-height: 1.4; cursor: pointer; }
.view-subagent-btn:hover { background: var(--el-color-primary-light-9); }
.status-icon.success { color: var(--el-color-success); }
.status-icon.error { color: var(--el-color-danger); }
.status-icon.running, .status-icon.pending { color: var(--el-color-primary); }
.status-icon.running { animation: tool-spin 1s linear infinite; }
@keyframes tool-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
.approval-badge, .truncated-badge { display: inline-flex; flex-shrink: 0; align-items: center; justify-content: center; width: 18px; height: 18px; border-radius: 3px; cursor: default; }
.approval-badge.approved, .approval-badge.jev, .approval-badge.rule, .approval-badge.yolo { background: var(--el-color-success-light-9); color: var(--el-color-success); }
.approval-badge.denied { background: var(--el-color-danger-light-9); color: var(--el-color-danger); }
.truncated-badge { background: var(--el-color-warning-light-9); color: var(--el-color-warning); }
.expand-icon { color: var(--el-text-color-secondary); font-size: 12px; transform: rotate(-90deg); transition: transform 0.2s; }
.expand-icon.expanded { transform: rotate(0deg); }
.tool-body { padding: 5px 5px; }
.tool-path-row { display: block; max-width: 100%; margin-bottom: 6px; overflow: hidden; color: var(--el-text-color-secondary); font-family: 'SF Mono', Monaco, Consolas, monospace; font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.code-block-wrapper { position: relative; margin-bottom: 8px; }
.code-block-wrapper:last-child { margin-bottom: 0; }
.copy-btn { position: absolute; top: 6px; right: 6px; display: flex; align-items: center; justify-content: center; width: 24px; height: 24px; padding: 0; border: 0; border-radius: 4px; background: var(--el-fill-color-light); color: var(--el-text-color-secondary); cursor: pointer; opacity: 0; transition: opacity 0.15s, color 0.15s; }
.code-block-wrapper:hover .copy-btn, .copy-btn:focus-visible { opacity: 1; }
.copy-btn:hover { color: var(--el-text-color-primary); }
.result-label { margin-bottom: 4px; color: var(--el-text-color-secondary); font-size: 12px; letter-spacing: 0.5px; text-transform: uppercase; }
.result-content { max-height: 200px; margin: 0; padding: 8px 12px; overflow: auto; border-radius: 4px; background: var(--el-fill-color); }
.result-content code { padding: 0; background: none; color: var(--el-text-color-regular); font-family: 'SF Mono', Monaco, Consolas, monospace; font-size: 12px; white-space: pre; }
.diff-footer-row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin-top: 2px; }
.exit-badge { flex-shrink: 0; padding: 3px 6px; border-radius: 3px; font-family: monospace; font-size: 12px; line-height: 1; white-space: nowrap; }
.exit-badge.ok { background: var(--el-color-success-light-9); color: var(--el-color-success); }
.exit-badge.fail { background: var(--el-color-danger-light-9); color: var(--el-color-danger); }
.edit-summary { color: var(--el-text-color-secondary); font-family: 'SF Mono', Monaco, Consolas, monospace; font-size: 12px; white-space: pre-wrap; word-break: break-all; }
.expand-result-btn { padding: 0; border: 0; background: none; color: var(--el-color-primary); font-size: 12px; cursor: pointer; }
.expand-result-btn:hover { text-decoration: underline; }
.result-expand-row { margin-top: 2px; }
.result-view-switch { display: inline-flex; gap: 4px; margin-bottom: 8px; }
.view-switch-btn { padding: 2px 10px; border: 1px solid var(--el-border-color); border-radius: 4px; background: var(--el-fill-color-light); color: var(--el-text-color-secondary); font-size: 12px; cursor: pointer; }
.view-switch-btn.active { border-color: var(--el-color-primary); color: var(--el-color-primary); }
.image-preview { display: block; max-width: 120px; max-height: 90px; margin-bottom: 8px; border: 1px solid var(--el-border-color-lighter); border-radius: 4px; cursor: zoom-in; }
.image-preview :deep(img) { max-width: 120px; max-height: 90px; object-fit: contain; }
.image-loading { margin-bottom: 8px; color: var(--el-text-color-secondary); font-size: 12px; }
</style>
