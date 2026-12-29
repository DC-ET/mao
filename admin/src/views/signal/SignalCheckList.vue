<template>
  <div v-loading="loading" class="admin-check-wrap">
    <el-empty v-if="!loading && rows.length === 0" description="暂无轮询记录" :image-size="48" />
    <template v-else-if="rows.length > 0">
      <div class="toolbar">
        <div class="filter-pills">
          <button
            v-for="tab in filterTabs"
            :key="tab.key"
            type="button"
            class="filter-pill"
            :class="[`filter-pill--${tab.tone}`, { active: activeFilter === tab.key }]"
            :disabled="tab.key !== 'all' && tab.count === 0"
            @click="activeFilter = tab.key"
          >
            <span>{{ tab.label }}</span>
            <span class="filter-count">{{ tab.count }}</span>
          </button>
        </div>
        <el-button v-if="filteredRows.length > 0" link size="small" @click="toggleExpandAll">
          {{ allExpanded ? '全部收起' : '全部展开' }}
        </el-button>
      </div>

      <el-empty v-if="filteredRows.length === 0" description="当前页暂无该状态的轮询记录" :image-size="40" />

      <div v-else class="check-list">
        <article
          v-for="item in filteredRows"
          :key="item.key"
          class="check-card"
          :class="[`check-card--${item.kind}`, { 'is-expanded': item.expanded }]"
        >
          <div
            class="check-head"
            role="button"
            tabindex="0"
            :aria-expanded="item.expanded"
            @click="toggleRow(item.key)"
            @keydown.enter.prevent.self="toggleRow(item.key)"
            @keydown.space.prevent.self="toggleRow(item.key)"
          >
            <div class="head-left">
              <el-tag :type="item.tagType" size="small" effect="light">{{ item.kindLabel }}</el-tag>
              <time class="check-time">{{ item.timeText }}</time>
              <span v-if="item.statusChip" class="code-chip" :class="{ 'code-chip--bad': item.statusChipBad }">
                {{ item.statusChip }}
              </span>
              <span v-if="item.durationText" class="check-duration">{{ item.durationText }}</span>
            </div>
            <div class="head-right">
              <el-button
                v-if="item.row.triggeredSessionId"
                link
                type="primary"
                size="small"
                @click.stop="emit('open-session', item.row.triggeredSessionId)"
              >
                会话 #{{ item.row.triggeredSessionId }}
              </el-button>
              <el-tag v-if="item.warningText" type="warning" size="small" effect="plain">
                {{ item.warningText }}
              </el-tag>
              <button
                type="button"
                class="expand-btn"
                :aria-label="item.expanded ? '收起详情' : '展开详情'"
                :aria-expanded="item.expanded"
                @click.stop="toggleRow(item.key)"
              >
                <el-icon :size="13" class="chevron" :class="{ rotated: item.expanded }"><ArrowRight /></el-icon>
              </button>
            </div>
          </div>

          <div
            v-if="!item.expanded && item.collapsedSummary"
            class="collapsed-preview"
            role="button"
            tabindex="0"
            :class="{ 'is-error': item.kind === 'error' }"
            @click="toggleRow(item.key)"
            @keydown.enter.prevent="toggleRow(item.key)"
            @keydown.space.prevent="toggleRow(item.key)"
          >
            {{ item.collapsedSummary }}
          </div>

          <div v-if="item.expanded" class="check-body">
            <div v-if="item.row.error" class="error-panel">
              <div class="panel-bar">
                <span class="error-title">{{ item.row.changed === 1 ? '触发失败' : '探针失败' }}</span>
                <el-button link size="small" @click="copyText(item.row.error, `${item.key}:err`)">
                  {{ copiedKey === `${item.key}:err` ? '已复制' : '复制' }}
                </el-button>
              </div>
              <pre class="error-pre">{{ item.row.error }}</pre>
            </div>

            <template v-if="item.diff && item.hasSnippets">
              <div v-if="item.diff.isCompactValue || compareMode === 'STATUS_CODE'" class="compact-compare">
                <div class="panel-bar">
                  <span class="panel-label">{{ valueSourceLabel }}</span>
                  <el-button link size="small" @click="copyText(`旧值：${item.diff.oldDisplayText || '—'}\n新值：${item.diff.newDisplayText || '—'}`, `${item.key}:compact`)">
                    {{ copiedKey === `${item.key}:compact` ? '已复制' : '复制' }}
                  </el-button>
                </div>
                <div class="compact-row">
                  <span class="compact-val compact-val--old"><b>旧</b> <code>{{ item.diff.oldDisplayText || '—' }}</code></span>
                  <span class="compact-arrow">→</span>
                  <span class="compact-val compact-val--new"><b>新</b> <code>{{ item.diff.newDisplayText || '—' }}</code></span>
                </div>
              </div>

              <div v-else class="diff-box">
                <div class="diff-toolbar">
                  <div class="diff-meta">
                    <span class="panel-label">{{ valueSourceLabel }}</span>
                    <span v-if="item.diff.removedCount > 0" class="stat-chip stat-chip--del">-{{ item.diff.removedCount }}</span>
                    <span v-if="item.diff.addedCount > 0" class="stat-chip stat-chip--add">+{{ item.diff.addedCount }}</span>
                    <span v-if="item.diff.isPrettyJson" class="stat-chip stat-chip--neutral">JSON</span>
                    <span v-if="item.diff.oldTruncated || item.diff.newTruncated" class="stat-chip stat-chip--neutral">前 500 字</span>
                  </div>
                  <div class="diff-controls">
                    <el-radio-group
                      :model-value="getViewMode(item.key)"
                      size="small"
                      @update:model-value="(val: string | number | boolean | undefined) => setViewMode(item.key, val as DiffViewMode)"
                    >
                      <el-radio-button value="diff">差异对比</el-radio-button>
                      <el-radio-button value="split">新旧对照</el-radio-button>
                      <el-radio-button value="new">新值</el-radio-button>
                    </el-radio-group>
                    <el-button link size="small" @click="copyDiff(item.key, item.diff)">
                      {{ copiedKey === `${item.key}:diff` ? '已复制' : '复制' }}
                    </el-button>
                  </div>
                </div>

                <div
                  v-if="getViewMode(item.key) === 'diff'"
                  class="diff-scroll"
                  :class="{ 'is-unclamped': isUnclamped(item.key) }"
                >
                  <div class="diff-lines">
                    <template v-for="(entry, eIdx) in item.diff.collapsed" :key="eIdx">
                      <template v-if="entry.kind === 'fold'">
                        <template v-if="isFoldOpened(item.key, entry.id)">
                          <div v-for="(fLine, fIdx) in entry.lines" :key="`f-${entry.id}-${fIdx}`" class="diff-line diff-line--equal">
                            <span class="diff-sign"> </span>
                            <span class="diff-text">{{ fLine.text || '\u200b' }}</span>
                          </div>
                        </template>
                        <button v-else type="button" class="diff-fold-row" @click="openFold(item.key, entry.id)">
                          ⋯ 展开 {{ entry.hiddenCount }} 行未变内容
                        </button>
                      </template>
                      <div v-else class="diff-line" :class="`diff-line--${entry.line.type}`">
                        <span class="diff-sign">{{ entry.line.type === 'add' ? '+' : entry.line.type === 'del' ? '-' : ' ' }}</span>
                        <span v-if="entry.line.segments && entry.line.segments.length > 0" class="diff-text">
                          <template v-for="(seg, sIdx) in entry.line.segments" :key="sIdx">
                            <mark v-if="seg.type === 'add'" class="seg-add">{{ seg.text }}</mark>
                            <mark v-else-if="seg.type === 'del'" class="seg-del">{{ seg.text }}</mark>
                            <template v-else>{{ seg.text }}</template>
                          </template>
                        </span>
                        <span v-else class="diff-text">{{ entry.line.text || '\u200b' }}</span>
                      </div>
                    </template>
                  </div>
                </div>

                <div v-else-if="getViewMode(item.key) === 'split'" class="split-compare">
                  <div class="split-pane">
                    <div class="split-head">
                      <span><i class="dot dot--del" /> 变更前（旧值）</span>
                      <el-button link size="small" @click="copyText(item.diff.oldDisplayText, `${item.key}:old`)">
                        {{ copiedKey === `${item.key}:old` ? '已复制' : '复制' }}
                      </el-button>
                    </div>
                    <pre class="pane-pre" :class="{ 'is-unclamped': isUnclamped(item.key) }">{{ item.diff.oldDisplayText || '—' }}</pre>
                  </div>
                  <div class="split-pane">
                    <div class="split-head">
                      <span><i class="dot dot--add" /> 变更后（新值）</span>
                      <el-button link size="small" @click="copyText(item.diff.newDisplayText, `${item.key}:new`)">
                        {{ copiedKey === `${item.key}:new` ? '已复制' : '复制' }}
                      </el-button>
                    </div>
                    <pre class="pane-pre" :class="{ 'is-unclamped': isUnclamped(item.key) }">{{ item.diff.newDisplayText || '—' }}</pre>
                  </div>
                </div>

                <pre v-else class="sample-pre" :class="{ 'is-unclamped': isUnclamped(item.key) }">{{ item.diff.newDisplayText || '—' }}</pre>

                <div v-if="canUnclampItem(item)" class="diff-footer">
                  <el-button link type="primary" size="small" @click="toggleUnclamp(item.key)">
                    {{ isUnclamped(item.key) ? '收起高度' : '展开完整高度' }}
                  </el-button>
                </div>
              </div>
            </template>

            <div v-else-if="!item.row.error && item.unchangedSample" class="sample-box">
              <div class="panel-bar">
                <div class="diff-meta">
                  <span class="panel-label">本次采样值</span>
                  <span v-if="item.unchangedSample.pretty" class="stat-chip stat-chip--neutral">JSON</span>
                  <span v-if="item.unchangedSample.truncated" class="stat-chip stat-chip--neutral">前 500 字</span>
                </div>
                <el-button link size="small" @click="copyText(item.unchangedSample.text, `${item.key}:sample`)">
                  {{ copiedKey === `${item.key}:sample` ? '已复制' : '复制' }}
                </el-button>
              </div>
              <pre class="sample-pre">{{ item.unchangedSample.text || '（空输出）' }}</pre>
            </div>

            <div v-else-if="!item.row.error" class="no-snapshot">无采样快照记录</div>
          </div>
        </article>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ArrowRight } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import type { SignalCompareMode, SignalProbeType, SignalWatcherWarning } from '@mao/contracts'
import { computeSignalDiff, stripSignalTruncation, tryPrettySignalJson, type SignalDiffResult } from '@mao/contracts'
import { formatDateTime } from '../../utils/datetime'

export interface AdminCheckRow {
  id?: number
  checkedAt: string | null
  httpStatus: number | null
  exitCode?: number | null
  valueHash: string | null
  oldValueSnippet: string | null
  newValueSnippet: string | null
  changed: number
  triggeredSessionId: number | null
  error: string | null
  durationMs: number | null
  warning: SignalWatcherWarning | null
}

type FilterKey = 'all' | 'changed' | 'error' | 'unchanged'
type DiffViewMode = 'diff' | 'split' | 'new'
type CheckKind = 'changed' | 'error' | 'unchanged'

const WARNING_LABELS: Record<SignalWatcherWarning, string> = {
  TRIGGER_RATE_LIMITED: '触发频次超限'
}

const props = defineProps<{
  rows: AdminCheckRow[]
  loading: boolean
  compareMode: SignalCompareMode
  probeType?: SignalProbeType
  jsonPath?: string | null
}>()

const emit = defineEmits<{
  'open-session': [sessionId: number]
}>()

const activeFilter = ref<FilterKey>('all')
const expandedKeys = ref<Set<string>>(new Set())
const viewModeMap = ref<Record<string, DiffViewMode>>({})
const openedFolds = ref<Set<string>>(new Set())
const unclampedKeys = ref<Set<string>>(new Set())
const copiedKey = ref<string | null>(null)
let copyTimer: ReturnType<typeof setTimeout> | null = null

const valueSourceLabel = computed(() => {
  if (props.compareMode === 'STATUS_CODE') return 'HTTP 状态码'
  if (props.compareMode === 'JSON_FIELD') return `字段 ${props.jsonPath ?? ''}`.trim()
  return props.probeType === 'SCRIPT' ? '脚本输出' : '响应体样本'
})

function rowKey(row: AdminCheckRow, idx: number): string {
  return row.id != null ? String(row.id) : `idx-${idx}`
}

function rowKind(row: AdminCheckRow): CheckKind {
  if (row.error) return 'error'
  if (row.changed === 1) return 'changed'
  return 'unchanged'
}

function clipSingleLine(text: string, maxLen = 96): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen)}…`
}

const preparedRows = computed(() =>
  props.rows.map((row, idx) => {
    const key = rowKey(row, idx)
    const kind = rowKind(row)
    const kindLabel = kind === 'error' ? '失败' : kind === 'changed' ? '变化' : '未变'
    const tagType: 'danger' | 'warning' | 'success' =
      kind === 'error' ? 'danger' : kind === 'changed' ? 'warning' : 'success'

    let statusChip: string | null = null
    let statusChipBad = false
    if (row.httpStatus != null) {
      statusChip = `HTTP ${row.httpStatus}`
      statusChipBad = row.httpStatus >= 400
    } else if (row.exitCode != null) {
      statusChip = `exit ${row.exitCode}`
      statusChipBad = row.exitCode !== 0
    }

    const hasSnippets = row.oldValueSnippet != null || row.newValueSnippet != null
    let diff: SignalDiffResult | null = null
    let unchangedSample: { text: string; truncated: boolean; pretty: boolean } | null = null
    if (row.changed === 1 && hasSnippets) {
      diff = computeSignalDiff(row.oldValueSnippet, row.newValueSnippet)
    } else if (!row.error && row.newValueSnippet != null) {
      const stripped = stripSignalTruncation(row.newValueSnippet)
      const pretty = tryPrettySignalJson(stripped.text, stripped.truncated)
      unchangedSample = { text: pretty.text, truncated: stripped.truncated, pretty: pretty.pretty }
    }

    let collapsedSummary = ''
    if (row.error) collapsedSummary = clipSingleLine(row.error)
    else if (diff) collapsedSummary = diff.summaryText
    else if (unchangedSample) collapsedSummary = clipSingleLine(unchangedSample.text || '（空输出）')

    return {
      key,
      row,
      kind,
      kindLabel,
      tagType,
      timeText: formatDateTime(row.checkedAt),
      statusChip,
      statusChipBad,
      durationText: row.durationMs != null ? `${row.durationMs}ms` : null,
      warningText: row.warning ? (WARNING_LABELS[row.warning] ?? row.warning) : null,
      expanded: expandedKeys.value.has(key),
      hasSnippets,
      diff,
      unchangedSample,
      collapsedSummary
    }
  })
)

const counts = computed(() => {
  let changed = 0
  let error = 0
  let unchanged = 0
  for (const item of preparedRows.value) {
    if (item.kind === 'changed') changed++
    else if (item.kind === 'error') error++
    else unchanged++
  }
  return { all: preparedRows.value.length, changed, error, unchanged }
})

const filterTabs = computed(() => [
  { key: 'all' as const, label: '本页全部', count: counts.value.all, tone: 'all' },
  { key: 'changed' as const, label: '变化', count: counts.value.changed, tone: 'changed' },
  { key: 'error' as const, label: '失败', count: counts.value.error, tone: 'error' },
  { key: 'unchanged' as const, label: '未变', count: counts.value.unchanged, tone: 'unchanged' }
])

const filteredRows = computed(() =>
  activeFilter.value === 'all' ? preparedRows.value : preparedRows.value.filter((item) => item.kind === activeFilter.value)
)

const allExpanded = computed(() =>
  filteredRows.value.length > 0 && filteredRows.value.every((item) => item.expanded)
)

watch(
  () => props.rows,
  (rows) => {
    const next = new Set<string>()
    let autoExpanded = 0
    rows.forEach((row, idx) => {
      const kind = rowKind(row)
      if ((kind === 'changed' || kind === 'error') && autoExpanded < 3) {
        next.add(rowKey(row, idx))
        autoExpanded++
      }
    })
    expandedKeys.value = next
    openedFolds.value = new Set()
    unclampedKeys.value = new Set()
    viewModeMap.value = {}
    activeFilter.value = 'all'
  },
  { immediate: true }
)

function toggleRow(key: string): void {
  const next = new Set(expandedKeys.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  expandedKeys.value = next
}

function toggleExpandAll(): void {
  const next = new Set(expandedKeys.value)
  if (allExpanded.value) {
    for (const item of filteredRows.value) next.delete(item.key)
  } else {
    for (const item of filteredRows.value) next.add(item.key)
  }
  expandedKeys.value = next
}

function getViewMode(key: string): DiffViewMode {
  return viewModeMap.value[key] ?? 'diff'
}

function setViewMode(key: string, mode: DiffViewMode): void {
  viewModeMap.value = { ...viewModeMap.value, [key]: mode }
}

function isFoldOpened(rowId: string, foldId: number): boolean {
  return openedFolds.value.has(`${rowId}:${foldId}`)
}

function openFold(rowId: string, foldId: number): void {
  const next = new Set(openedFolds.value)
  next.add(`${rowId}:${foldId}`)
  openedFolds.value = next
}

function canUnclampItem(item: { key: string; diff: SignalDiffResult | null }): boolean {
  const diff = item.diff
  if (!diff || diff.isCompactValue || props.compareMode === 'STATUS_CODE') return false
  const mode = getViewMode(item.key)
  if (mode === 'split') {
    return diff.lines.length > 9 || diff.newDisplayText.length > 360 || diff.oldDisplayText.length > 360
  }
  if (mode === 'new') {
    return diff.newDisplayText.split('\n').length > 12 || diff.newDisplayText.length > 720
  }
  return diff.lines.length > 12 || diff.newDisplayText.length + diff.oldDisplayText.length > 950
}

function isUnclamped(key: string): boolean {
  return unclampedKeys.value.has(key)
}

function toggleUnclamp(key: string): void {
  const next = new Set(unclampedKeys.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  unclampedKeys.value = next
}

function copyDiff(key: string, diff: SignalDiffResult): void {
  const mode = getViewMode(key)
  const text =
    mode === 'new'
      ? diff.newDisplayText
      : mode === 'split'
        ? `--- 旧值 ---\n${diff.oldDisplayText}\n\n+++ 新值 +++\n${diff.newDisplayText}`
        : diff.lines.map((l) => `${l.type === 'add' ? '+ ' : l.type === 'del' ? '- ' : '  '}${l.text}`).join('\n')
  void copyText(text, `${key}:diff`)
}

async function copyText(text: string, token: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    copiedKey.value = token
    if (copyTimer) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      if (copiedKey.value === token) copiedKey.value = null
    }, 1500)
  } catch {
    ElMessage.warning('复制失败，请手动选中复制')
  }
}
</script>

<style scoped>
.admin-check-wrap {
  min-height: 120px;
}

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}

.filter-pills {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.filter-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 9px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 999px;
  background: var(--el-bg-color);
  color: var(--el-text-color-secondary);
  font-size: 12px;
  cursor: pointer;
}

.filter-pill:disabled {
  opacity: 0.45;
  cursor: default;
}

.filter-pill.active {
  background: var(--el-color-primary-light-9);
  border-color: var(--el-color-primary-light-5);
  color: var(--el-color-primary);
  font-weight: 500;
}

.filter-pill--changed.active {
  background: var(--el-color-warning-light-9);
  border-color: var(--el-color-warning-light-5);
  color: var(--el-color-warning-dark-2);
}

.filter-pill--error.active {
  background: var(--el-color-danger-light-9);
  border-color: var(--el-color-danger-light-5);
  color: var(--el-color-danger);
}

.filter-pill--unchanged.active {
  background: var(--el-color-success-light-9);
  border-color: var(--el-color-success-light-5);
  color: var(--el-color-success-dark-2);
}

.filter-count {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.check-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.check-card {
  border: 1px solid var(--el-border-color-lighter);
  border-left-width: 3px;
  border-radius: 6px;
  background: var(--el-bg-color);
  overflow: hidden;
}

.check-card--changed { border-left-color: var(--el-color-warning); }
.check-card--error { border-left-color: var(--el-color-danger); }
.check-card--unchanged { border-left-color: var(--el-border-color); }
.check-card--unchanged.is-expanded { border-left-color: var(--el-color-success); }

.check-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 8px 12px;
  cursor: pointer;
  flex-wrap: wrap;
}

.check-head:hover {
  background: var(--el-fill-color-lighter);
}

.head-left,
.head-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.head-right {
  margin-left: auto;
}

.check-time,
.code-chip,
.check-duration {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.code-chip {
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--el-fill-color-light);
  color: var(--el-text-color-regular);
  font-size: 11px;
}

.code-chip--bad {
  background: var(--el-color-danger-light-9);
  color: var(--el-color-danger);
}

.check-duration {
  color: var(--el-text-color-secondary);
  font-size: 11px;
}

.expand-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: none;
  background: transparent;
  color: var(--el-text-color-secondary);
  cursor: pointer;
}

.chevron {
  transition: transform 0.16s ease;
}

.chevron.rotated {
  transform: rotate(90deg);
}

.collapsed-preview {
  padding: 0 12px 8px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
  color: var(--el-text-color-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
}

.collapsed-preview.is-error {
  color: var(--el-color-danger);
}

.check-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 12px 12px;
  border-top: 1px solid var(--el-border-color-lighter);
  background: var(--el-fill-color-blank);
}

.panel-bar,
.diff-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.panel-bar {
  margin-bottom: 6px;
}

.panel-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--el-text-color-secondary);
}

.error-panel {
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid var(--el-color-danger-light-7);
  background: var(--el-color-danger-light-9);
}

.error-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--el-color-danger);
}

.error-pre {
  margin: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.55;
  color: var(--el-color-danger);
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.compact-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.compact-val {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 6px;
  font-size: 12px;
}

.compact-val--old {
  background: rgba(207, 34, 46, 0.12);
  color: #cf222e;
}

.compact-val--new {
  background: rgba(26, 127, 55, 0.12);
  color: #1a7f37;
}

.compact-arrow {
  color: var(--el-text-color-secondary);
}

.diff-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.diff-meta,
.diff-controls {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.stat-chip {
  padding: 0 6px;
  height: 18px;
  line-height: 18px;
  border-radius: 4px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  font-weight: 600;
}

.stat-chip--add { background: rgba(26, 127, 55, 0.12); color: #1a7f37; }
.stat-chip--del { background: rgba(207, 34, 46, 0.12); color: #cf222e; }
.stat-chip--neutral { background: var(--el-fill-color-light); color: var(--el-text-color-secondary); font-weight: 500; }

.diff-scroll {
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
  background: var(--el-bg-color);
  max-height: 300px;
  overflow: auto;
}

.diff-scroll.is-unclamped { max-height: none; }

.diff-lines {
  display: flex;
  flex-direction: column;
  padding: 4px 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.6;
}

.diff-line {
  display: grid;
  grid-template-columns: 22px minmax(0, 1fr);
  padding: 1px 10px 1px 4px;
}

.diff-line--equal { color: var(--el-text-color-secondary); }
.diff-line--add { background: rgba(26, 127, 55, 0.12); color: var(--el-text-color-primary); }
.diff-line--del { background: rgba(207, 34, 46, 0.12); color: var(--el-text-color-primary); }

.diff-sign { text-align: center; font-weight: 700; user-select: none; }
.diff-line--add .diff-sign { color: #1a7f37; }
.diff-line--del .diff-sign { color: #cf222e; }

.diff-text {
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.seg-add { background: rgba(26, 127, 55, 0.24); color: inherit; border-radius: 2px; padding: 0 1px; }
.seg-del { background: rgba(207, 34, 46, 0.24); color: inherit; border-radius: 2px; padding: 0 1px; text-decoration: line-through; }

.diff-fold-row {
  display: block;
  width: 100%;
  border: none;
  border-top: 1px dashed var(--el-border-color-lighter);
  border-bottom: 1px dashed var(--el-border-color-lighter);
  background: var(--el-fill-color-lighter);
  color: var(--el-text-color-secondary);
  font-size: 11px;
  padding: 4px 10px;
  cursor: pointer;
}

.split-compare {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.split-pane {
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
  background: var(--el-bg-color);
  overflow: hidden;
  min-width: 0;
}

.split-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 8px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-lighter);
  border-bottom: 1px solid var(--el-border-color-lighter);
}

.dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 999px;
  vertical-align: middle;
}

.dot--del { background: #cf222e; }
.dot--add { background: #1a7f37; }

.pane-pre,
.sample-pre {
  margin: 0;
  padding: 8px 10px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
  max-height: 260px;
  overflow: auto;
}

.pane-pre.is-unclamped,
.sample-pre.is-unclamped { max-height: none; }

.sample-box .sample-pre {
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
  background: var(--el-bg-color);
}

.diff-footer {
  display: flex;
  justify-content: center;
}

.no-snapshot {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  text-align: center;
  padding: 6px 0;
}

@media (max-width: 640px) {
  .split-compare {
    grid-template-columns: 1fr;
  }
}
</style>
