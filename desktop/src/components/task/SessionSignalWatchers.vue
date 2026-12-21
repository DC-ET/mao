<template>
  <div class="session-signal-watchers">
    <div v-if="loading && sortedWatchers.length === 0" class="auto-skeleton">
      <div class="skeleton-line"></div>
      <div class="skeleton-line short"></div>
    </div>

    <div v-else-if="error && sortedWatchers.length === 0" class="auto-error">
      <span>信号哨兵加载失败</span>
      <button type="button" class="auto-link-btn" @click="emit('refresh')">重试</button>
    </div>

    <div v-else-if="sortedWatchers.length === 0" class="auto-empty">
      <span class="auto-empty-text">本会话暂无关联信号哨兵</span>
      <button type="button" class="auto-link-btn" @click="emit('manage')">
        管理全部
        <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <path d="M4 8L8 4M8 4H4.75M8 4V7.25" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
    </div>

    <div v-else class="auto-list">
      <article
        v-for="watcher in sortedWatchers"
        :key="watcher.id"
        class="watcher-card"
        :class="`status-${watcher.status.toLowerCase()}`"
      >
        <div class="watcher-head">
          <span
            class="status-dot"
            :class="[watcherTone(watcher.status), { 'mao-breath': watcher.status === 'ACTIVE' }]"
            aria-hidden="true"
          ></span>
          <span class="watcher-name" :title="watcher.name">{{ watcher.name }}</span>
          <span class="mini-pill" :class="`tone-${watcherTone(watcher.status)}`">
            {{ WATCHER_STATUS_LABELS[watcher.status] }}
          </span>
        </div>

        <div class="watcher-tags">
          <span class="relation-tag" :class="`rel-${relationOf(watcher)}`">
            {{ WATCHER_RELATION_LABELS[relationOf(watcher)] }}
          </span>
          <span class="meta-chip">{{ formatIntervalCompact(watcher.intervalMinutes) }}</span>
          <span class="meta-chip">{{ WATCHER_PROBE_LABELS[watcher.probeType] }} · {{ WATCHER_COMPARE_LABELS[watcher.compareMode] }}</span>
        </div>

        <div class="watcher-target" :title="targetText(watcher)">
          <code>{{ targetText(watcher) }}</code>
        </div>

        <div class="watcher-telemetry">
          <span>轮询 {{ watcher.lastCheckedAt ? formatRelativeTime(watcher.lastCheckedAt) + '前' : '从未' }}</span>
          <span class="sep" aria-hidden="true">·</span>
          <span>变化 {{ watcher.lastChangedAt ? formatRelativeTime(watcher.lastChangedAt) + '前' : '从未' }}</span>
          <span v-if="watcher.consecutiveFailures > 0" class="fail-chip">连败 {{ watcher.consecutiveFailures }} 次</span>
        </div>

        <button
          v-if="watcher.lastChangeOldSnippet != null || watcher.lastChangeNewSnippet != null"
          type="button"
          class="change-preview-btn"
          :title="lastChangeSummary(watcher)"
          @click="openChecks(watcher)"
        >
          <span class="change-preview-label">最近变化</span>
          <span class="change-preview-text">{{ lastChangeSummary(watcher) }}</span>
        </button>

        <div class="watcher-actions">
          <button
            type="button"
            class="micro-btn micro-btn-primary"
            aria-label="查看哨兵轮询记录"
            title="查看轮询记录"
            @click="openChecks(watcher)"
          >
            <el-icon :size="12"><Tickets /></el-icon>
            <span>记录</span>
          </button>

          <button
            type="button"
            class="micro-btn"
            :disabled="testingId === watcher.id"
            aria-label="立即测试哨兵探针"
            title="立即测试探针"
            @click="runProbeTest(watcher)"
          >
            <el-icon :size="12"><Aim /></el-icon>
            <span>{{ testingId === watcher.id ? '测试中' : '测试' }}</span>
          </button>

          <button
            type="button"
            class="micro-btn"
            :disabled="togglingIds.has(watcher.id)"
            :aria-label="watcher.status === 'ACTIVE' ? '暂停信号哨兵' : '启用信号哨兵'"
            :title="watcher.status === 'ACTIVE' ? '暂停哨兵' : '重新启用哨兵'"
            @click="toggleStatus(watcher)"
          >
            <el-icon :size="12"><VideoPause v-if="watcher.status === 'ACTIVE'" /><VideoPlay v-else /></el-icon>
            <span>{{ watcher.status === 'ACTIVE' ? '暂停' : '启用' }}</span>
          </button>
        </div>
      </article>
    </div>

    <SignalCheckDrawer
      v-model="checksVisible"
      :watcher="checksWatcher"
      :checks="checks"
      :loading="checksLoading"
      :page="checksPage"
      @page-change="handleChecksPage"
      @refresh="reloadChecks"
      @open-session="handleOpenSession"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { Aim, Tickets, VideoPause, VideoPlay } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import { computeSignalDiff } from '@mao/contracts'
import {
  listSignalWatcherChecks,
  setSignalWatcherStatus,
  testSignalWatcher,
  type SignalWatcherCheckPage,
  type SignalWatcherStatus,
  type SignalWatcherView,
} from '../../api'
import { useRelativeTime, formatRelativeTime } from '../../composables/useRelativeTime'
import SignalCheckDrawer from '../../views/settings/SignalCheckDrawer.vue'
import {
  formatIntervalCompact,
  resolveWatcherSessionRelation,
  sortSessionSignalWatchers,
  WATCHER_COMPARE_LABELS,
  WATCHER_PROBE_LABELS,
  WATCHER_RELATION_LABELS,
  WATCHER_STATUS_LABELS,
} from '../../utils/sessionAutomation'

const props = defineProps<{
  watchers: SignalWatcherView[]
  sessionId: number | null
  loading?: boolean
  error?: boolean
}>()

const emit = defineEmits<{
  refresh: []
  'watcher-updated': [watcher: SignalWatcherView]
  manage: []
  'open-session': [sessionId: number]
}>()

useRelativeTime()

const sortedWatchers = computed(() => sortSessionSignalWatchers(props.watchers))

const togglingIds = ref<Set<number>>(new Set())
const testingId = ref<number | null>(null)

const checksVisible = ref(false)
const checksLoading = ref(false)
const checksPage = ref(1)
const checksWatcher = ref<SignalWatcherView | null>(null)
const checks = ref<SignalWatcherCheckPage>({ rows: [], total: 0 })

function watcherTone(status: SignalWatcherStatus): 'green' | 'amber' | 'red' {
  if (status === 'ACTIVE') return 'green'
  if (status === 'PAUSED') return 'amber'
  return 'red'
}

function relationOf(watcher: SignalWatcherView) {
  return resolveWatcherSessionRelation(watcher, props.sessionId)
}

function targetText(watcher: SignalWatcherView): string {
  return watcher.probeType === 'SCRIPT'
    ? `脚本 ${watcher.scriptPath ?? ''}`
    : `${watcher.method} ${watcher.url}`
}

function lastChangeSummary(watcher: SignalWatcherView): string {
  const diff = computeSignalDiff(watcher.lastChangeOldSnippet, watcher.lastChangeNewSnippet)
  if (watcher.compareMode === 'JSON_FIELD' && watcher.jsonPath) {
    return `${watcher.jsonPath}: ${diff.summaryText}`
  }
  return diff.summaryText
}

async function loadChecks(watcherId: number, page: number) {
  checksLoading.value = true
  try {
    checks.value = await listSignalWatcherChecks(watcherId, { page, size: 20 })
  } catch {
    checks.value = { rows: [], total: 0 }
  } finally {
    checksLoading.value = false
  }
}

function openChecks(watcher: SignalWatcherView) {
  checksWatcher.value = watcher
  checksPage.value = 1
  checksVisible.value = true
  void loadChecks(watcher.id, 1)
}

function handleChecksPage(page: number) {
  checksPage.value = page
  if (checksWatcher.value) void loadChecks(checksWatcher.value.id, page)
}

function reloadChecks() {
  if (checksWatcher.value) void loadChecks(checksWatcher.value.id, checksPage.value)
}

function handleOpenSession(sessionId: number) {
  checksVisible.value = false
  emit('open-session', sessionId)
}

async function runProbeTest(watcher: SignalWatcherView) {
  if (testingId.value != null) return
  testingId.value = watcher.id
  try {
    const res = await testSignalWatcher(watcher.id)
    if (res.error) {
      ElMessage.warning(`探针失败：${res.error}`)
    } else if (!res.parseOk) {
      ElMessage.warning(`探针返回但判定解析失败（${res.durationMs}ms）`)
    } else {
      const code = res.exitCode != null ? `exit ${res.exitCode}` : (res.httpStatus != null ? `HTTP ${res.httpStatus}` : 'OK')
      ElMessage.success(`探针正常 · ${code} · ${res.durationMs}ms`)
    }
  } catch {
    // 拦截器已提示
  } finally {
    testingId.value = null
  }
}

async function toggleStatus(watcher: SignalWatcherView) {
  if (togglingIds.value.has(watcher.id)) return
  const nextStatus: 'ACTIVE' | 'PAUSED' = watcher.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE'
  const next = new Set(togglingIds.value)
  next.add(watcher.id)
  togglingIds.value = next
  try {
    const updated = await setSignalWatcherStatus(watcher.id, nextStatus)
    emit('watcher-updated', updated)
    ElMessage.success(nextStatus === 'ACTIVE' ? '哨兵已启用' : '哨兵已暂停')
  } catch {
    // 拦截器已提示
  } finally {
    const settled = new Set(togglingIds.value)
    settled.delete(watcher.id)
    togglingIds.value = settled
  }
}
</script>

<style scoped>
.session-signal-watchers {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.auto-skeleton {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 4px 0;
}

.skeleton-line {
  height: 12px;
  border-radius: 4px;
  background: var(--panel-hover);
}

.skeleton-line.short {
  width: 62%;
}

.auto-error,
.auto-empty {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 2px;
  font-size: var(--panel-text-sub);
  color: var(--panel-muted);
}

.auto-empty-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.auto-link-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
  padding: 2px 6px;
  border: none;
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--panel-primary);
  font-family: inherit;
  font-size: var(--panel-text-sub);
  font-weight: 500;
  cursor: pointer;
  transition: background-color var(--aw-motion-fast) ease;
}

.auto-link-btn:hover {
  background: var(--panel-primary-soft);
}

.auto-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.watcher-card {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 10px;
  border-radius: 8px;
  border: 1px solid var(--panel-line);
  background: var(--panel-surface-subtle);
  transition: border-color var(--aw-motion-fast) ease;
}

.watcher-card:hover {
  border-color: var(--panel-line-strong);
}

.watcher-card.status-disabled {
  border-color: color-mix(in srgb, var(--panel-red) 32%, var(--panel-line));
}

.watcher-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}

.status-dot.green { background: var(--panel-green); }
.status-dot.amber { background: var(--panel-amber); }
.status-dot.red { background: var(--panel-red); }

.watcher-name {
  flex: 1;
  min-width: 0;
  font-size: var(--panel-text-title);
  font-weight: 550;
  line-height: 1.35;
  color: var(--panel-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mini-pill {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: var(--aw-radius-pill);
  font-size: var(--panel-text-micro);
  font-weight: 500;
  line-height: 15px;
  white-space: nowrap;
}

.mini-pill.tone-green {
  color: var(--panel-green);
  background: var(--panel-green-soft);
}

.mini-pill.tone-amber {
  color: var(--panel-amber);
  background: var(--panel-amber-soft);
}

.mini-pill.tone-red {
  color: var(--panel-red);
  background: var(--panel-red-soft);
}

.watcher-tags {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}

.relation-tag,
.meta-chip {
  padding: 1px 5.5px;
  border-radius: 4px;
  font-size: var(--panel-text-micro);
  line-height: 15px;
  white-space: nowrap;
}

.relation-tag.rel-specified {
  color: var(--panel-primary);
  background: var(--panel-primary-soft);
  font-weight: 500;
}

.relation-tag.rel-reuse {
  color: var(--panel-violet);
  background: var(--panel-violet-soft);
  font-weight: 500;
}

.relation-tag.rel-triggered {
  color: var(--panel-muted);
  background: var(--panel-hover);
}

.meta-chip {
  color: var(--panel-muted);
  background: var(--panel-hover);
}

.watcher-target {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.watcher-target code {
  font-family: var(--aw-font-mono);
  font-size: var(--panel-text-meta);
  color: var(--panel-ink-2);
}

.watcher-telemetry {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  font-size: var(--panel-text-meta);
  line-height: 1.3;
  color: var(--panel-muted);
  font-variant-numeric: tabular-nums;
}

.sep {
  opacity: 0.5;
}

.fail-chip {
  margin-left: auto;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--panel-red-soft);
  color: var(--panel-red);
  font-size: var(--panel-text-micro);
  font-weight: 500;
}

.change-preview-btn {
  appearance: none;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 6px;
  width: 100%;
  padding: 5px 7px;
  border: 1px solid var(--panel-line);
  border-radius: 6px;
  background: var(--panel-surface);
  color: var(--panel-ink-2);
  font-family: inherit;
  font-size: var(--panel-text-meta);
  line-height: 1.35;
  text-align: left;
  cursor: pointer;
  transition: border-color var(--aw-motion-fast) ease, background-color var(--aw-motion-fast) ease;
}

.change-preview-btn:hover {
  border-color: var(--panel-primary-line);
  background: var(--panel-primary-soft);
}

.change-preview-label {
  flex-shrink: 0;
  padding: 0 4px;
  border-radius: 3px;
  background: var(--panel-primary-soft);
  color: var(--panel-primary);
  font-size: 10px;
  font-weight: 600;
}

.change-preview-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--aw-font-mono);
  font-size: var(--panel-text-micro);
}

.watcher-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  padding-top: 4px;
  border-top: 1px solid var(--panel-line);
}

.micro-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  height: 24px;
  padding: 0 7px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--panel-muted);
  font-family: inherit;
  font-size: var(--panel-text-meta);
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color var(--aw-motion-fast) ease, color var(--aw-motion-fast) ease;
}

.micro-btn:hover:not(:disabled) {
  background: var(--panel-hover);
  color: var(--panel-ink);
}

.micro-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.micro-btn-primary:hover:not(:disabled) {
  color: var(--panel-primary);
  background: var(--panel-primary-soft);
}
</style>
