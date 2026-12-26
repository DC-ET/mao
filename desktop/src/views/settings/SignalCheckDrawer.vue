<template>
  <el-drawer
    :model-value="modelValue"
    size="min(760px, calc(100vw - 32px))"
    class="signal-check-drawer"
    @update:model-value="(val: boolean) => emit('update:modelValue', val)"
  >
    <template #header>
      <div class="drawer-head">
        <div class="drawer-head-main">
          <div class="drawer-title-row">
            <span class="drawer-title">轮询记录</span>
            <span v-if="checks.total > 0" class="total-pill">{{ checks.total }}</span>
          </div>
          <div v-if="watcher" class="drawer-sub">
            <span class="watcher-name" :title="watcher.name">{{ watcher.name }}</span>
            <span class="meta-chip">{{ probeTypeLabel }}</span>
            <span class="meta-chip">{{ compareModeText }}</span>
          </div>
        </div>
        <button
          type="button"
          class="head-icon-btn"
          aria-label="刷新轮询记录"
          title="刷新"
          :disabled="loading"
          @click="emit('refresh')"
        >
          <el-icon :size="15" :class="{ 'is-spinning': loading }"><Refresh /></el-icon>
        </button>
      </div>
    </template>

    <div v-if="loading && checks.rows.length === 0" class="empty-state">加载中…</div>
    <div v-else-if="checks.rows.length === 0" class="empty-state">暂无轮询记录</div>
    <div v-else class="drawer-content">
      <!-- 本页筛选与批量折叠控制 -->
      <div class="checks-toolbar">
        <div class="filter-pills" role="tablist" aria-label="按本页状态筛选">
          <button
            v-for="tab in filterTabs"
            :key="tab.key"
            type="button"
            role="tab"
            :aria-selected="activeFilter === tab.key"
            class="filter-pill"
            :class="[`filter-pill--${tab.tone}`, { active: activeFilter === tab.key }]"
            :disabled="tab.key !== 'all' && tab.count === 0"
            @click="activeFilter = tab.key"
          >
            <span>{{ tab.label }}</span>
            <span class="filter-count">{{ tab.count }}</span>
          </button>
        </div>
        <button
          v-if="filteredRows.length > 0"
          type="button"
          class="text-action-btn"
          @click="toggleExpandAll"
        >
          {{ allExpanded ? '全部收起' : '全部展开' }}
        </button>
      </div>

      <div v-if="filteredRows.length === 0" class="empty-state empty-state-compact">
        当前页暂无该状态的轮询记录
      </div>

      <div v-else class="check-list">
        <article
          v-for="item in filteredRows"
          :key="item.key"
          class="check-card"
          :class="[`check-card--${item.kind}`, { 'is-expanded': item.expanded }]"
        >
          <!-- 顶部元信息单行：点击整行展开/收起 -->
          <div class="check-card-head" @click="toggleRow(item.key)">
            <div class="head-left">
              <span class="status-badge" :class="`status-badge--${item.kind}`">{{ item.kindLabel }}</span>
              <time class="check-time">{{ item.timeText }}</time>
              <span
                v-if="item.statusChip"
                class="code-chip"
                :class="{ 'code-chip--bad': item.statusChipBad }"
              >
                {{ item.statusChip }}
              </span>
              <span v-if="item.durationText" class="check-duration">{{ item.durationText }}</span>
            </div>

            <div class="head-right">
              <button
                v-if="item.row.triggeredSessionId"
                type="button"
                class="session-chip"
                :title="`打开会话 #${item.row.triggeredSessionId}`"
                @click.stop="emit('open-session', item.row.triggeredSessionId)"
              >
                <span>会话 #{{ item.row.triggeredSessionId }}</span>
                <el-icon :size="11"><TopRight /></el-icon>
              </button>
              <span v-if="item.warningText" class="warn-chip" :title="item.warningText">
                <el-icon :size="12"><Warning /></el-icon>
                <span>{{ item.warningText }}</span>
              </span>
              <button
                type="button"
                class="expand-btn"
                :aria-label="item.expanded ? '收起详情' : '展开详情'"
                :aria-expanded="item.expanded"
                :title="item.expanded ? '收起详情' : '展开详情'"
                @click.stop="toggleRow(item.key)"
              >
                <el-icon :size="13" class="expand-chevron" :class="{ rotated: item.expanded }">
                  <ArrowRight />
                </el-icon>
              </button>
            </div>
          </div>

          <!-- 折叠态紧凑摘要 -->
          <div
            v-if="!item.expanded && item.collapsedSummary"
            class="collapsed-preview"
            :class="{ 'collapsed-preview--error': item.kind === 'error', 'collapsed-preview--changed': item.kind === 'changed' }"
            @click="toggleRow(item.key)"
          >
            {{ item.collapsedSummary }}
          </div>

          <!-- 展开态详情主体 -->
          <div v-if="item.expanded" class="check-card-body">
            <!-- 错误横幅：纯探针失败 / 触发失败均优先醒目展示 -->
            <div v-if="item.row.error" class="error-panel">
              <div class="panel-bar">
                <span class="error-panel-title">
                  <el-icon :size="13"><CircleCloseFilled /></el-icon>
                  {{ item.row.changed === 1 ? '触发失败' : '探针失败' }}
                </span>
                <button
                  type="button"
                  class="copy-btn"
                  :aria-label="copiedKey === `${item.key}:err` ? '已复制错误信息' : '复制错误信息'"
                  :title="copiedKey === `${item.key}:err` ? '已复制' : '复制错误信息'"
                  @click="copyText(item.row.error, `${item.key}:err`)"
                >
                  <el-icon :size="12"><Check v-if="copiedKey === `${item.key}:err`" /><CopyDocument v-else /></el-icon>
                  <span>{{ copiedKey === `${item.key}:err` ? '已复制' : '复制' }}</span>
                </button>
              </div>
              <pre class="error-pre">{{ item.row.error }}</pre>
            </div>

            <!-- 变化内容对比（含触发失败时附带的新旧值对） -->
            <template v-if="item.diff && item.hasSnippets">
              <!-- 短单行值 / 状态码：极简横向对照卡片 -->
              <div v-if="item.diff.isCompactValue || compareMode === 'STATUS_CODE'" class="compact-compare">
                <div class="panel-bar">
                  <span class="panel-label">{{ valueSourceLabel }}</span>
                  <button
                    type="button"
                    class="copy-btn"
                    :aria-label="copiedKey === `${item.key}:compact` ? '已复制对比内容' : '复制对比内容'"
                    :title="copiedKey === `${item.key}:compact` ? '已复制' : '复制'"
                    @click="copyText(compactCopyText(item.diff), `${item.key}:compact`)"
                  >
                    <el-icon :size="12"><Check v-if="copiedKey === `${item.key}:compact`" /><CopyDocument v-else /></el-icon>
                    <span>{{ copiedKey === `${item.key}:compact` ? '已复制' : '复制' }}</span>
                  </button>
                </div>
                <div class="compact-compare-row">
                  <div class="compact-val compact-val--old">
                    <span class="compact-tag">旧</span>
                    <code class="compact-code">{{ item.diff.oldDisplayText || '—' }}</code>
                  </div>
                  <span class="compact-arrow" aria-hidden="true">→</span>
                  <div class="compact-val compact-val--new">
                    <span class="compact-tag">新</span>
                    <code class="compact-code">{{ item.diff.newDisplayText || '—' }}</code>
                  </div>
                </div>
              </div>

              <!-- 多行 / 长文本：支持 差异对比 / 新旧对照 / 仅看新值 三种视图 -->
              <div v-else class="diff-box">
                <div class="diff-toolbar">
                  <div class="diff-meta">
                    <span class="panel-label">{{ valueSourceLabel }}</span>
                    <span v-if="item.diff.removedCount > 0" class="stat-chip stat-chip--del">-{{ item.diff.removedCount }}</span>
                    <span v-if="item.diff.addedCount > 0" class="stat-chip stat-chip--add">+{{ item.diff.addedCount }}</span>
                    <span v-if="item.diff.isPrettyJson" class="stat-chip stat-chip--neutral">JSON</span>
                    <el-tooltip
                      v-if="item.diff.oldTruncated || item.diff.newTruncated"
                      content="后端单侧最多保留前 500 字样本用于对比"
                      :show-after="250"
                    >
                      <span class="stat-chip stat-chip--neutral">前 500 字</span>
                    </el-tooltip>
                  </div>

                  <div class="diff-controls">
                    <div class="view-switch" role="group" aria-label="详情展示模式">
                      <button
                        v-for="mode in DIFF_MODES"
                        :key="mode.key"
                        type="button"
                        class="view-switch-btn"
                        :class="{ active: getViewMode(item.key) === mode.key }"
                        @click="setViewMode(item.key, mode.key)"
                      >
                        {{ mode.label }}
                      </button>
                    </div>
                    <button
                      type="button"
                      class="copy-btn"
                      :aria-label="copiedKey === `${item.key}:diff` ? '已复制' : '复制内容'"
                      :title="copiedKey === `${item.key}:diff` ? '已复制' : '复制当前视图内容'"
                      @click="copyDiffContent(item.key, item.diff)"
                    >
                      <el-icon :size="12"><Check v-if="copiedKey === `${item.key}:diff`" /><CopyDocument v-else /></el-icon>
                      <span>{{ copiedKey === `${item.key}:diff` ? '已复制' : '复制' }}</span>
                    </button>
                  </div>
                </div>

                <!-- 视图 1：差异对比（行级 + 行内字符级高亮 + 可展开折叠的未变上下文） -->
                <div
                  v-if="getViewMode(item.key) === 'diff'"
                  class="diff-code-scroll"
                  :class="{ 'is-unclamped': isUnclamped(item.key) }"
                >
                  <div class="diff-lines">
                    <template v-for="(entry, entryIdx) in item.diff.collapsed" :key="entryIdx">
                      <template v-if="entry.kind === 'fold'">
                        <template v-if="isFoldOpened(item.key, entry.id)">
                          <div
                            v-for="(fLine, fIdx) in entry.lines"
                            :key="`f-${entry.id}-${fIdx}`"
                            class="diff-line diff-line--equal"
                          >
                            <span class="diff-sign" aria-hidden="true"> </span>
                            <span class="diff-text">{{ fLine.text || '\u200b' }}</span>
                          </div>
                        </template>
                        <button
                          v-else
                          type="button"
                          class="diff-fold-row"
                          @click="openFold(item.key, entry.id)"
                        >
                          ⋯ 展开 {{ entry.hiddenCount }} 行未变内容
                        </button>
                      </template>

                      <div
                        v-else
                        class="diff-line"
                        :class="`diff-line--${entry.line.type}`"
                      >
                        <span class="diff-sign" aria-hidden="true">
                          {{ entry.line.type === 'add' ? '+' : entry.line.type === 'del' ? '-' : ' ' }}
                        </span>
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

                <!-- 视图 2：新旧对照（桌面并排，窄屏自动上下堆叠） -->
                <div v-else-if="getViewMode(item.key) === 'split'" class="split-compare">
                  <div class="split-pane split-pane--old">
                    <div class="split-pane-head">
                      <span class="split-pane-title">
                        <span class="dot dot--del" />变更前（旧值）
                        <span v-if="item.diff.oldTruncated" class="pane-trunc">已截断</span>
                      </span>
                      <button
                        type="button"
                        class="copy-btn copy-btn-mini"
                        :aria-label="copiedKey === `${item.key}:old` ? '已复制旧值' : '复制旧值'"
                        :title="copiedKey === `${item.key}:old` ? '已复制' : '复制旧值'"
                        @click="copyText(item.diff.oldDisplayText, `${item.key}:old`)"
                      >
                        <el-icon :size="11"><Check v-if="copiedKey === `${item.key}:old`" /><CopyDocument v-else /></el-icon>
                      </button>
                    </div>
                    <pre class="pane-pre" :class="{ 'is-unclamped': isUnclamped(item.key) }">{{ item.diff.oldDisplayText || '—' }}</pre>
                  </div>
                  <div class="split-pane split-pane--new">
                    <div class="split-pane-head">
                      <span class="split-pane-title">
                        <span class="dot dot--add" />变更后（新值）
                        <span v-if="item.diff.newTruncated" class="pane-trunc">已截断</span>
                      </span>
                      <button
                        type="button"
                        class="copy-btn copy-btn-mini"
                        :aria-label="copiedKey === `${item.key}:new` ? '已复制新值' : '复制新值'"
                        :title="copiedKey === `${item.key}:new` ? '已复制' : '复制新值'"
                        @click="copyText(item.diff.newDisplayText, `${item.key}:new`)"
                      >
                        <el-icon :size="11"><Check v-if="copiedKey === `${item.key}:new`" /><CopyDocument v-else /></el-icon>
                      </button>
                    </div>
                    <pre class="pane-pre" :class="{ 'is-unclamped': isUnclamped(item.key) }">{{ item.diff.newDisplayText || '—' }}</pre>
                  </div>
                </div>

                <!-- 视图 3：仅看新值 -->
                <pre v-else class="sample-pre" :class="{ 'is-unclamped': isUnclamped(item.key) }">{{ item.diff.newDisplayText || '—' }}</pre>

                <div v-if="canUnclampItem(item)" class="diff-footer">
                  <button type="button" class="unclamp-btn" @click="toggleUnclamp(item.key)">
                    {{ isUnclamped(item.key) ? '收起高度' : '展开完整高度' }}
                  </button>
                </div>
              </div>
            </template>

            <!-- 未变行展开：干净展示本次采样值 -->
            <div v-else-if="!item.row.error && item.unchangedSample" class="sample-box">
              <div class="panel-bar">
                <div class="diff-meta">
                  <span class="panel-label">本次采样值</span>
                  <span v-if="item.unchangedSample.pretty" class="stat-chip stat-chip--neutral">JSON</span>
                  <span v-if="item.unchangedSample.truncated" class="stat-chip stat-chip--neutral">前 500 字</span>
                </div>
                <button
                  type="button"
                  class="copy-btn"
                  :aria-label="copiedKey === `${item.key}:sample` ? '已复制采样值' : '复制采样值'"
                  :title="copiedKey === `${item.key}:sample` ? '已复制' : '复制采样值'"
                  @click="copyText(item.unchangedSample.text, `${item.key}:sample`)"
                >
                  <el-icon :size="12"><Check v-if="copiedKey === `${item.key}:sample`" /><CopyDocument v-else /></el-icon>
                  <span>{{ copiedKey === `${item.key}:sample` ? '已复制' : '复制' }}</span>
                </button>
              </div>
              <pre class="sample-pre">{{ item.unchangedSample.text || '（空输出）' }}</pre>
            </div>

            <!-- 历史无快照记录 -->
            <div v-else-if="!item.row.error" class="no-snapshot">无采样快照记录</div>
          </div>
        </article>
      </div>

      <div v-if="checks.total > pageSize" class="pager">
        <el-pagination
          :current-page="page"
          :page-size="pageSize"
          :total="checks.total"
          layout="prev, pager, next"
          small
          @current-change="(next: number) => emit('page-change', next)"
        />
      </div>
    </div>
  </el-drawer>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  ArrowRight,
  Check,
  CircleCloseFilled,
  CopyDocument,
  Refresh,
  TopRight,
  Warning
} from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import type { SignalCompareMode, SignalWatcherWarning } from '@mao/contracts'
import {
  computeSignalDiff,
  stripSignalTruncation,
  tryPrettySignalJson,
  type SignalDiffResult
} from '@mao/contracts'
import { copyText as copyTextWithFallback } from '../../utils/clipboard'
import type { SignalWatcherCheckPage, SignalWatcherCheckView, SignalWatcherView } from '../../api'

type FilterKey = 'all' | 'changed' | 'error' | 'unchanged'
type DiffViewMode = 'diff' | 'split' | 'new'
type CheckKind = 'changed' | 'error' | 'unchanged'

const DIFF_MODES: ReadonlyArray<{ key: DiffViewMode; label: string }> = [
  { key: 'diff', label: '差异对比' },
  { key: 'split', label: '新旧对照' },
  { key: 'new', label: '新值' }
]

const COMPARE_MODE_LABELS: Record<SignalCompareMode, string> = {
  HASH: '内容哈希',
  JSON_FIELD: 'JSON 字段',
  STATUS_CODE: 'HTTP 状态码'
}

const WARNING_LABELS: Record<SignalWatcherWarning, string> = {
  TRIGGER_RATE_LIMITED: '触发频次超限'
}

const props = withDefaults(defineProps<{
  modelValue: boolean
  watcher: SignalWatcherView | null
  checks: SignalWatcherCheckPage
  loading: boolean
  page: number
  pageSize?: number
}>(), {
  pageSize: 20
})

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  'page-change': [page: number]
  refresh: []
  'open-session': [sessionId: number]
}>()

const activeFilter = ref<FilterKey>('all')
const expandedKeys = ref<Set<string>>(new Set())
const viewModeMap = ref<Record<string, DiffViewMode>>({})
const openedFolds = ref<Set<string>>(new Set())
const unclampedKeys = ref<Set<string>>(new Set())
const copiedKey = ref<string | null>(null)
let copyTimer: ReturnType<typeof setTimeout> | null = null

const compareMode = computed<SignalCompareMode>(() => props.watcher?.compareMode ?? 'HASH')

const probeTypeLabel = computed(() =>
  props.watcher?.probeType === 'SCRIPT' ? 'Shell 脚本' : 'HTTP 接口'
)

const compareModeText = computed(() => {
  const mode = compareMode.value
  if (mode === 'JSON_FIELD' && props.watcher?.jsonPath) {
    return `${COMPARE_MODE_LABELS[mode]} · ${props.watcher.jsonPath}`
  }
  return COMPARE_MODE_LABELS[mode] ?? mode
})

const valueSourceLabel = computed(() => {
  const mode = compareMode.value
  if (mode === 'STATUS_CODE') return 'HTTP 状态码'
  if (mode === 'JSON_FIELD') return `字段 ${props.watcher?.jsonPath ?? ''}`.trim()
  return props.watcher?.probeType === 'SCRIPT' ? '脚本输出' : '响应体样本'
})

function rowKey(row: SignalWatcherCheckView, idx: number): string {
  return row.id != null ? String(row.id) : `idx-${idx}`
}

function rowKind(row: SignalWatcherCheckView): CheckKind {
  if (row.error) return 'error'
  if (row.changed === 1) return 'changed'
  return 'unchanged'
}

function formatTime(value: string | null): string {
  if (!value) return '-'
  return value.replace('T', ' ').slice(0, 19)
}

function warningText(warning: string | null): string | null {
  if (!warning) return null
  return WARNING_LABELS[warning as SignalWatcherWarning] ?? warning
}

function clipSingleLine(text: string, maxLen = 96): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen)}…`
}

interface PreparedRow {
  key: string
  row: SignalWatcherCheckView
  kind: CheckKind
  kindLabel: string
  timeText: string
  statusChip: string | null
  statusChipBad: boolean
  durationText: string | null
  warningText: string | null
  expanded: boolean
  hasSnippets: boolean
  diff: SignalDiffResult | null
  unchangedSample: { text: string; truncated: boolean; pretty: boolean } | null
  collapsedSummary: string
}

const preparedRows = computed<PreparedRow[]>(() =>
  props.checks.rows.map((row, idx) => {
    const key = rowKey(row, idx)
    const kind = rowKind(row)
    const kindLabel = kind === 'error' ? '失败' : kind === 'changed' ? '变化' : '未变'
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
      unchangedSample = {
        text: pretty.text,
        truncated: stripped.truncated,
        pretty: pretty.pretty
      }
    }

    let collapsedSummary = ''
    if (row.error) {
      collapsedSummary = clipSingleLine(row.error)
    } else if (diff) {
      collapsedSummary = diff.summaryText
    } else if (unchangedSample) {
      collapsedSummary = clipSingleLine(unchangedSample.text || '（空输出）')
    }

    return {
      key,
      row,
      kind,
      kindLabel,
      timeText: formatTime(row.checkedAt),
      statusChip,
      statusChipBad,
      durationText: row.durationMs != null ? `${row.durationMs}ms` : null,
      warningText: warningText(row.warning),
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

const filteredRows = computed(() => {
  if (activeFilter.value === 'all') return preparedRows.value
  return preparedRows.value.filter((item) => item.kind === activeFilter.value)
})

const allExpanded = computed(() =>
  filteredRows.value.length > 0 && filteredRows.value.every((item) => item.expanded)
)

/**
 * 每次换页或换哨兵加载完数据后初始化默认展开态：
 * 优先展开前 3 条「变化 / 失败」记录，未变记录默认折叠，避免首屏被无关采样淹没。
 */
watch(
  () => props.checks.rows,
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
  },
  { immediate: true }
)

watch(
  () => props.watcher?.id,
  () => {
    activeFilter.value = 'all'
  }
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

function canUnclampItem(item: PreparedRow): boolean {
  const diff = item.diff
  if (!diff || diff.isCompactValue || compareMode.value === 'STATUS_CODE') return false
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

function compactCopyText(diff: SignalDiffResult): string {
  return `旧值：${diff.oldDisplayText || '—'}\n新值：${diff.newDisplayText || '—'}`
}

function copyDiffContent(key: string, diff: SignalDiffResult): void {
  const mode = getViewMode(key)
  let text = ''
  if (mode === 'new') {
    text = diff.newDisplayText
  } else if (mode === 'split') {
    text = `--- 旧值 ---\n${diff.oldDisplayText}\n\n+++ 新值 +++\n${diff.newDisplayText}`
  } else {
    text = diff.lines
      .map((line) => {
        const prefix = line.type === 'add' ? '+ ' : line.type === 'del' ? '- ' : '  '
        return `${prefix}${line.text}`
      })
      .join('\n')
  }
  void copyText(text, `${key}:diff`)
}

async function copyText(text: string, token: string): Promise<void> {
  if (await copyTextWithFallback(text)) {
    copiedKey.value = token
    if (copyTimer) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      if (copiedKey.value === token) copiedKey.value = null
    }, 1500)
  } else {
    ElMessage.warning('复制失败，请手动选中复制')
  }
}
</script>

<style scoped>
.drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  min-width: 0;
  padding-right: 4px;
}

.drawer-head-main {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.drawer-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.drawer-title {
  font-size: 16px;
  font-weight: 600;
  color: var(--aw-ink);
  line-height: 1.3;
}

.total-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 18px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--aw-surface-hover);
  color: var(--aw-ink-muted);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.drawer-sub {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.watcher-name {
  font-size: 12px;
  font-weight: 500;
  color: var(--aw-ink-muted-64);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 260px;
}

.meta-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--aw-surface-hover);
  color: var(--aw-ink-muted);
  font-size: 11px;
  line-height: 1.5;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.head-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-ink-muted);
  cursor: pointer;
  flex-shrink: 0;
  transition: color 0.15s, background 0.15s, border-color 0.15s;
}

.head-icon-btn:hover:not(:disabled) {
  color: var(--aw-ink);
  background: var(--aw-surface-hover);
}

.head-icon-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.is-spinning {
  animation: signal-spin 0.9s linear infinite;
}

@keyframes signal-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

.empty-state {
  text-align: center;
  padding: 40px 16px;
  color: var(--aw-ink-muted);
  font-size: 13px;
}

.empty-state-compact {
  padding: 28px 16px;
}

.drawer-content {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

/* ── 顶部筛选条 ───────────────────────────────────────────────── */

.checks-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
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
  border: 1px solid var(--aw-divider-soft);
  border-radius: 999px;
  background: var(--aw-surface);
  color: var(--aw-ink-muted);
  font-size: 12px;
  cursor: pointer;
  transition: background 0.15s, color 0.15s, border-color 0.15s;
}

.filter-pill:hover:not(:disabled) {
  color: var(--aw-ink);
  border-color: var(--aw-hairline);
}

.filter-pill:disabled {
  opacity: 0.42;
  cursor: default;
}

.filter-pill.active {
  background: var(--aw-primary-lighter);
  border-color: var(--aw-primary-line);
  color: var(--aw-primary);
  font-weight: 500;
}

.filter-pill--changed.active {
  background: var(--panel-amber-soft);
  border-color: rgba(245, 158, 11, 0.35);
  color: var(--panel-amber);
}

.filter-pill--error.active {
  background: var(--panel-red-soft);
  border-color: rgba(220, 38, 38, 0.3);
  color: var(--panel-red);
}

.filter-pill--unchanged.active {
  background: var(--panel-green-soft);
  border-color: rgba(26, 127, 55, 0.28);
  color: var(--panel-green);
}

.filter-count {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  opacity: 0.85;
}

.text-action-btn {
  border: none;
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 12px;
  padding: 3px 6px;
  border-radius: var(--aw-radius-xs);
  cursor: pointer;
}

.text-action-btn:hover {
  color: var(--aw-ink);
  background: var(--aw-surface-hover);
}

/* ── 时间线卡片列表 ───────────────────────────────────────────── */

.check-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.check-card {
  position: relative;
  border: 1px solid var(--aw-divider-soft);
  border-left-width: 3px;
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface);
  overflow: hidden;
  transition: border-color 0.15s, box-shadow 0.15s;
}

.check-card:hover {
  border-color: var(--aw-hairline);
}

.check-card--changed {
  border-left-color: var(--panel-amber);
}

.check-card--error {
  border-left-color: var(--panel-red);
}

.check-card--unchanged {
  border-left-color: var(--aw-divider-soft);
}

.check-card--unchanged.is-expanded {
  border-left-color: var(--panel-green);
}

.check-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 9px 12px;
  cursor: pointer;
  user-select: none;
  flex-wrap: wrap;
}

.check-card-head:hover {
  background: var(--aw-surface-hover);
}

.head-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.head-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-left: auto;
}

.status-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.5;
}

.status-badge--changed {
  background: var(--panel-amber-soft);
  color: var(--panel-amber);
}

.status-badge--error {
  background: var(--panel-red-soft);
  color: var(--panel-red);
}

.status-badge--unchanged {
  background: var(--panel-green-soft);
  color: var(--panel-green);
}

.check-time {
  font-family: var(--aw-font-mono);
  font-size: 12px;
  font-weight: 500;
  color: var(--aw-ink);
  font-variant-numeric: tabular-nums;
}

.code-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--aw-surface-code);
  color: var(--aw-ink-muted-64);
  font-family: var(--aw-font-mono);
  font-size: 11px;
  line-height: 1.45;
}

.code-chip--bad {
  background: var(--panel-red-soft);
  color: var(--panel-red);
}

.check-duration {
  font-family: var(--aw-font-mono);
  font-size: 11px;
  color: var(--aw-ink-muted);
  font-variant-numeric: tabular-nums;
}

.session-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 22px;
  padding: 0 7px;
  border: 1px solid var(--aw-primary-line);
  border-radius: 999px;
  background: var(--aw-primary-soft);
  color: var(--aw-primary);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.15s;
}

.session-chip:hover {
  background: var(--aw-primary-lighter);
}

.warn-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 22px;
  padding: 0 7px;
  border-radius: 999px;
  background: var(--panel-amber-soft);
  color: var(--panel-amber);
  font-size: 11px;
  font-weight: 500;
}

.expand-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--aw-ink-muted);
  cursor: pointer;
}

.expand-btn:hover {
  color: var(--aw-ink);
}

.expand-chevron {
  transition: transform 0.16s ease;
}

.expand-chevron.rotated {
  transform: rotate(90deg);
}

/* ── 折叠态单行预览 ───────────────────────────────────────────── */

.collapsed-preview {
  padding: 0 12px 8px;
  font-family: var(--aw-font-mono);
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--aw-ink-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
}

.collapsed-preview--changed {
  color: var(--aw-ink-muted-64);
}

.collapsed-preview--error {
  color: var(--panel-red);
}

/* ── 展开态详情主体 ───────────────────────────────────────────── */

.check-card-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 12px 12px;
  border-top: 1px solid var(--aw-divider-soft);
  background: var(--panel-surface-subtle);
}

.panel-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.panel-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--aw-ink-muted);
}

.copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 7px;
  border: 1px solid var(--aw-hairline);
  border-radius: 4px;
  background: var(--aw-surface);
  color: var(--aw-ink-muted);
  font-size: 11px;
  cursor: pointer;
  flex-shrink: 0;
  transition: color 0.15s, border-color 0.15s, background 0.15s;
}

.copy-btn:hover {
  color: var(--aw-ink);
  border-color: var(--aw-ink-muted);
}

.copy-btn-mini {
  width: 22px;
  padding: 0;
  justify-content: center;
}

/* ── 错误面板 ─────────────────────────────────────────────────── */

.error-panel {
  border: 1px solid rgba(220, 38, 38, 0.22);
  border-radius: 6px;
  background: var(--panel-red-soft);
  padding: 8px 10px;
}

.error-panel-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 600;
  color: var(--panel-red);
}

.error-pre {
  margin: 0;
  font-family: var(--aw-font-mono);
  font-size: 12px;
  line-height: 1.55;
  color: var(--panel-red);
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
}

/* ── 紧凑单行对比（状态码 / 短字段） ──────────────────────────── */

.compact-compare {
  display: flex;
  flex-direction: column;
}

.compact-compare-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.compact-val {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 6px;
  max-width: 100%;
  min-width: 0;
}

.compact-val--old {
  background: var(--aw-diff-del-bg);
  color: var(--aw-diff-del);
}

.compact-val--new {
  background: var(--aw-diff-add-bg);
  color: var(--aw-diff-add);
}

.compact-tag {
  font-size: 10.5px;
  font-weight: 600;
  opacity: 0.8;
  flex-shrink: 0;
}

.compact-code {
  font-family: var(--aw-font-mono);
  font-size: 12.5px;
  font-weight: 600;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.compact-arrow {
  color: var(--aw-ink-muted);
  font-size: 13px;
  font-weight: 600;
}

/* ── 多行 / 长文本差异对比盒 ──────────────────────────────────── */

.diff-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.diff-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.diff-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.stat-chip {
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  height: 18px;
  border-radius: 4px;
  font-family: var(--aw-font-mono);
  font-size: 11px;
  font-weight: 600;
}

.stat-chip--add {
  background: var(--aw-diff-add-bg);
  color: var(--aw-diff-add);
}

.stat-chip--del {
  background: var(--aw-diff-del-bg);
  color: var(--aw-diff-del);
}

.stat-chip--neutral {
  background: var(--aw-surface-hover);
  color: var(--aw-ink-muted);
  font-weight: 500;
}

.diff-controls {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.view-switch {
  display: inline-flex;
  padding: 2px;
  border-radius: 6px;
  background: var(--aw-surface-hover);
  border: 1px solid var(--aw-divider-soft);
}

.view-switch-btn {
  border: none;
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 11px;
  font-weight: 500;
  padding: 2px 8px;
  border-radius: 4px;
  cursor: pointer;
  transition: background 0.14s, color 0.14s;
}

.view-switch-btn:hover {
  color: var(--aw-ink);
}

.view-switch-btn.active {
  background: var(--aw-surface);
  color: var(--aw-ink);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}

.diff-code-scroll {
  border: 1px solid var(--aw-divider-soft);
  border-radius: 6px;
  background: var(--aw-surface);
  max-height: 300px;
  overflow: auto;
}

.diff-code-scroll.is-unclamped {
  max-height: none;
}

.diff-lines {
  display: flex;
  flex-direction: column;
  padding: 4px 0;
  font-family: var(--aw-font-mono);
  font-size: 12px;
  line-height: 1.62;
}

.diff-line {
  display: grid;
  grid-template-columns: 22px minmax(0, 1fr);
  padding: 1px 10px 1px 4px;
}

.diff-line--equal {
  color: var(--aw-ink-muted-64);
}

.diff-line--add {
  background: var(--aw-diff-add-bg);
  color: var(--aw-ink);
}

.diff-line--del {
  background: var(--aw-diff-del-bg);
  color: var(--aw-ink);
}

.diff-sign {
  text-align: center;
  font-weight: 700;
  user-select: none;
  opacity: 0.78;
}

.diff-line--add .diff-sign {
  color: var(--aw-diff-add);
}

.diff-line--del .diff-sign {
  color: var(--aw-diff-del);
}

.diff-text {
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.seg-add {
  background: rgba(26, 127, 55, 0.24);
  color: inherit;
  border-radius: 2px;
  padding: 0 1px;
}

.seg-del {
  background: rgba(207, 34, 46, 0.24);
  color: inherit;
  border-radius: 2px;
  padding: 0 1px;
  text-decoration: line-through;
  text-decoration-color: rgba(207, 34, 46, 0.55);
}

.diff-fold-row {
  display: block;
  width: 100%;
  border: none;
  border-top: 1px dashed var(--aw-divider-soft);
  border-bottom: 1px dashed var(--aw-divider-soft);
  background: var(--aw-surface-hover);
  color: var(--aw-ink-muted);
  font-family: var(--aw-font-text);
  font-size: 11px;
  padding: 4px 10px;
  text-align: center;
  cursor: pointer;
}

.diff-fold-row:hover {
  color: var(--aw-primary);
}

/* ── 新旧双栏对照 ─────────────────────────────────────────────── */

.split-compare {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.split-pane {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--aw-divider-soft);
  border-radius: 6px;
  background: var(--aw-surface);
  overflow: hidden;
  min-width: 0;
}

.split-pane-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 5px 8px;
  border-bottom: 1px solid var(--aw-divider-soft);
  background: var(--aw-surface-hover);
}

.split-pane-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 600;
  color: var(--aw-ink-muted-64);
}

.dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  flex-shrink: 0;
}

.dot--del {
  background: var(--aw-diff-del);
}

.dot--add {
  background: var(--aw-diff-add);
}

.pane-trunc {
  font-size: 10px;
  font-weight: 500;
  color: var(--aw-ink-muted);
}

.pane-pre,
.sample-pre {
  margin: 0;
  padding: 8px 10px;
  font-family: var(--aw-font-mono);
  font-size: 12px;
  line-height: 1.6;
  color: var(--aw-ink);
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
  max-height: 260px;
  overflow: auto;
}

.pane-pre.is-unclamped,
.sample-pre.is-unclamped {
  max-height: none;
}

.sample-box {
  display: flex;
  flex-direction: column;
}

.sample-box .sample-pre {
  border: 1px solid var(--aw-divider-soft);
  border-radius: 6px;
  background: var(--aw-surface);
}

.diff-footer {
  display: flex;
  justify-content: center;
}

.unclamp-btn {
  border: none;
  background: transparent;
  color: var(--aw-primary);
  font-size: 11.5px;
  padding: 2px 8px;
  border-radius: 4px;
  cursor: pointer;
}

.unclamp-btn:hover {
  background: var(--aw-primary-soft);
}

.no-snapshot {
  font-size: 12px;
  color: var(--aw-ink-muted);
  text-align: center;
  padding: 6px 0;
}

.pager {
  display: flex;
  justify-content: flex-end;
  margin-top: 4px;
}

@media (max-width: 640px) {
  .split-compare {
    grid-template-columns: 1fr;
  }

  .watcher-name {
    max-width: 180px;
  }

  .pager {
    justify-content: flex-start;
    overflow-x: auto;
    overflow-y: hidden;
    -webkit-overflow-scrolling: touch;
    scrollbar-width: none;
  }

  .pager::-webkit-scrollbar {
    display: none;
  }
}
</style>

<style>
.signal-check-drawer .el-drawer__header {
  margin-bottom: 0;
  padding: 16px 20px 14px;
  border-bottom: 1px solid var(--aw-divider-soft);
}

.signal-check-drawer .el-drawer__body {
  padding: 14px 20px 20px;
}
</style>
