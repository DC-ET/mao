<template>
  <div
    ref="searchToggleRef"
    class="theme-toggle search-toggle"
    role="button"
    aria-label="搜索会话"
    tabindex="0"
    @click="openSearch"
    @keydown.enter.prevent="openSearch"
    @keydown.space.prevent="openSearch"
  >
    <el-icon :size="16"><Search /></el-icon>
  </div>
  <el-dialog
      v-model="isOpen"
      class="session-search-dialog"
      title="搜索会话"
      width="min(760px, calc(100vw - 32px))"
      align-center
      append-to-body
      modal-class="session-search-overlay"
      :show-close="false"
      :lock-scroll="true"
      @opened="onOpened"
      @closed="onClosed"
    >
      <template #header>
        <div class="search-header">
          <div>
            <h2>搜索会话</h2>
            <p>默认最近 7 天，可改选任意历史区间（最多 {{ searchMaxDays }} 个自然日），搜索你发过的消息</p>
          </div>
          <button class="search-close" type="button" aria-label="关闭搜索" @click="isOpen = false">
            <el-icon :size="18"><Close /></el-icon>
          </button>
        </div>
      </template>
      <div class="search-panel">
        <div class="search-query">
          <el-input
            ref="inputRef"
            v-model="keyword"
            class="search-input"
            size="large"
            placeholder="输入关键词"
            clearable
            :maxlength="100"
            @input="onKeywordInput"
            @keydown="onPanelKeydown"
          >
            <template #prefix><el-icon :size="18"><Search /></el-icon></template>
          </el-input>
          <button
            type="button"
            class="search-submit"
            :disabled="!canSubmitSearch"
            @click="submitSearch"
          >搜索</button>
        </div>
        <div class="search-filters">
          <el-select v-model="agentId" class="search-filter" clearable placeholder="全部 Agent" @change="onFilterChange">
            <el-option v-for="agent in agents" :key="agent.id" :label="agent.name || '未命名'" :value="agent.id" />
          </el-select>
          <el-date-picker
            v-model="dateRange"
            class="search-filter search-filter-date"
            popper-class="session-search-date-popper"
            :single-panel="isCompactViewport"
            type="daterange"
            value-format="YYYY-MM-DD"
            range-separator="至"
            start-placeholder="开始日期"
            end-placeholder="结束日期"
            clearable
            @change="onFilterChange"
          />
          <div class="search-type" role="tablist">
            <button type="button" :class="{ on: sessionType === '' }" @click="setSessionType('')">全部</button>
            <button type="button" :class="{ on: sessionType === 'NORMAL' }" @click="setSessionType('NORMAL')">主会话</button>
            <button type="button" :class="{ on: sessionType === 'SIDE_TASK' }" @click="setSessionType('SIDE_TASK')">边路</button>
          </div>
        </div>
        <div class="search-presets" role="group" aria-label="快捷时间范围">
          <button
            v-for="preset in presetRanges"
            :key="preset.key"
            type="button"
            class="search-preset"
            :class="{ on: activePresetKey === preset.key }"
            @click="applyPresetRange(preset.key)"
          >{{ preset.label }}</button>
        </div>
        <template v-if="status !== 'idle'">
          <div class="search-summary">
            <div class="search-summary-main">
              <span>{{ status === 'loading' ? '搜索中…' : status === 'results' ? `找到 ${results.length} 个相关会话` : status === 'empty' ? '找到 0 个相关会话' : '搜索结果' }}</span>
              <!-- 正文没扫完（超出扫描上限或超时）：如实提示，不把「没搜到」读成「不存在」 -->
              <span v-if="truncated" class="search-truncated" :title="truncatedTip">结果可能不全</span>
            </div>
            <span class="search-shortcuts"><kbd>↑</kbd><kbd>↓</kbd> 选择 <kbd>Enter</kbd> 打开 <kbd>Esc</kbd> 关闭</span>
          </div>
          <div class="search-body">
          <div v-if="status === 'loading'" class="search-tip">搜索中…</div>
          <div v-else-if="status === 'error'" class="search-tip">{{ errorTip || '搜索繁忙，请点「搜索」重试' }}</div>
          <div v-else-if="status === 'empty'" class="search-tip">未找到相关会话</div>
          <ul v-else ref="resultsRef" class="search-results">
            <li v-for="group in results" :key="group.sessionId" class="search-group">
              <div class="search-group-head">
                <span class="result-title">{{ group.title || '未命名会话' }}</span>
                <el-tag v-if="group.status === 'ARCHIVED'" size="small" type="info" class="result-tag">已归档</el-tag>
                <el-tag v-if="group.sessionType === 'SIDE_TASK'" size="small" type="warning" class="result-tag">边路</el-tag>
                <span v-if="group.agentName" class="result-agent">{{ group.agentName }}</span>
                <span class="result-time">{{ formatRelativeTime(group.updatedAt) }}</span>
                <span class="result-count">{{ group.hitCount }} 条示例</span>
              </div>
              <button
                v-for="row in visibleHits(group)"
                :key="row.hit.messageId"
                type="button"
                class="search-result-item"
                :class="{ active: row.flatIndex === activeIndex }"
                @mouseenter="activeIndex = row.flatIndex"
                @click="handleJump(group, row.hit)"
              >
                <div class="result-snippet">
                  <template v-for="(part, i) in highlightParts(row.hit.snippet, keyword)" :key="i">
                    <mark v-if="part.hit" class="snippet-hit">{{ part.text }}</mark>
                    <span v-else>{{ part.text }}</span>
                  </template>
                </div>
              </button>
            </li>
          </ul>
          </div>
        </template>
      </div>
    </el-dialog>
</template>

<script setup lang="ts">
import { ref, computed, nextTick, onMounted, onUnmounted, watch } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { Close, Search } from '@element-plus/icons-vue'
import { api, searchSessions } from '../../api'
import type { MessageSearchGroup, MessageSearchHit } from '../../types/chat'
import { useSessionStore, type TaskPhase } from '../../stores/session'
import { openSideTaskTabFor } from '../../composables/useCenterTabs'
import { beginSearchJumpFocusWindow, endSearchJumpFocusWindow, registerSearchJumpFocusTarget } from '../../composables/searchJumpFocus'
import { highlightParts } from './search-highlight'
import { DEFAULT_SESSION_SEARCH_MAX_DAYS, defaultSessionSearchRange, isValidSessionSearchRange, presetSessionSearchRange, sessionSearchPresetRanges } from '../../utils/sessionSearchRange'
import { getSessionSearchLimits } from '../../utils/sessionSearchLimits'

const sessionStore = useSessionStore()
const router = useRouter()
const route = useRoute()

const inputRef = ref()
const resultsRef = ref<HTMLUListElement>()
const keyword = ref('')
const results = ref<MessageSearchGroup[]>([])
const truncated = ref(false)
const activeIndex = ref(0)
const agentId = ref<number | null>(null)
const dateRange = ref<[string, string] | null>(defaultSessionSearchRange())
const errorTip = ref('')
const sessionType = ref<'' | 'NORMAL' | 'SIDE_TASK'>('')
const agents = ref<Array<{ id: number; name: string | null }>>([])
/** 可选历史区间上限（系统设置「会话搜索」，每次打开面板现取；取不到时为缺省值） */
const searchMaxDays = ref(DEFAULT_SESSION_SEARCH_MAX_DAYS)
/** truncated 没带实际扫描数（超时 / 闸门拒绝都可能），只能给通用原因，不编造具体覆盖面 */
const truncatedTip = computed(() => '消息正文检查有会话数上限或超时限制，扫不完时结果可能不全')
type SearchStatus = 'idle' | 'loading' | 'empty' | 'error' | 'results'
const status = ref<SearchStatus>('idle')
const isOpen = ref(false)
// 搜索触发按钮（.search-toggle）：跳转成功后焦点回归于此（技术方案 2026-11-07 D5 组件内部闭环）
const searchToggleRef = ref<HTMLElement | null>(null)

let requestSeq = 0
let abortController: AbortController | null = null
let debounceTimer: number | null = null

interface VisibleHit {
  hit: MessageSearchHit
  flatIndex: number
}

const canSubmitSearch = computed(() => keyword.value.trim().length > 0 && status.value !== 'loading')

const flatHits = computed(() => {
  const rows: Array<{ group: MessageSearchGroup; hit: MessageSearchHit }> = []
  for (const group of results.value) {
    for (const hit of group.hits) rows.push({ group, hit })
  }
  return rows
})

function visibleHits(group: MessageSearchGroup): VisibleHit[] {
  return flatHits.value
    .map((row, index) => ({ ...row, flatIndex: index }))
    .filter((row) => row.group.sessionId === group.sessionId)
    .map((row) => ({ hit: row.hit, flatIndex: row.flatIndex }))
}

// 移动断点口径同 composables/usePanelLayout.ts 的 isMobileDevice()；窄视口日期面板用单月模式，
// 否则 646px 双月面板在手机上必横向溢出并顶飞弹窗（2026-12-18）
const isCompactViewport = ref(window.innerWidth <= 768)
if (typeof window !== 'undefined') {
  window.addEventListener('resize', updateCompactViewport)
  onUnmounted(() => window.removeEventListener('resize', updateCompactViewport))
}
function updateCompactViewport() {
  isCompactViewport.value = window.innerWidth <= 768
}

function invalidatePending() {
  requestSeq++
  abortController?.abort()
  abortController = null
  if (debounceTimer != null) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
}

function openSearch() {
  isOpen.value = true
}

async function loadAgents() {
  if (agents.value.length > 0) return
  try {
    const { data } = await api.get('/agents', { params: { scope: 'client' } })
    agents.value = ((data || []) as Array<{ id: number; name: string | null; enabled?: number | boolean | null }>)
      .filter((agent) => agent.enabled !== false && agent.enabled !== 0)
  } catch {
    agents.value = []
  }
}

function onOpened() {
  dateRange.value = defaultSessionSearchRange()
  nextTick(() => inputRef.value?.focus())
  void loadAgents()
  void loadSearchLimits()
}

async function loadSearchLimits() {
  const limits = await getSessionSearchLimits()
  searchMaxDays.value = limits.maxDays
  // 上限被管理员调小于默认区间时把已选区间收窄到上限档，避免默认区间直接非法
  if (dateRange.value != null && !isValidSessionSearchRange(dateRange.value, limits.maxDays)) {
    dateRange.value = defaultSessionSearchRange(limits.maxDays)
  }
}

function onClosed() {
  invalidatePending()
  keyword.value = ''
  dateRange.value = defaultSessionSearchRange()
  errorTip.value = ''
  results.value = []
  truncated.value = false
  activeIndex.value = 0
  status.value = 'idle'
}

function onKeywordInput() {
  scheduleSearch()
}

function onFilterChange() {
  scheduleSearch()
}

function setSessionType(value: '' | 'NORMAL' | 'SIDE_TASK') {
  sessionType.value = value
  onFilterChange()
}

const presetRanges = computed(() => sessionSearchPresetRanges(searchMaxDays.value))
const rangeErrorTip = computed(() => (dateRange.value == null
  ? `请选择时间范围（最多 ${searchMaxDays.value} 个自然日）`
  : `时间范围不能超过 ${searchMaxDays.value} 个自然日`))

/** 当前 dateRange 命中的快捷区间 key（实时算，用户手改日期面板后高亮自动跟随/消失）。 */
const activePresetKey = computed(() => {
  const range = dateRange.value
  if (range == null) return ''
  for (const preset of presetRanges.value) {
    const target = presetSessionSearchRange(preset.key, new Date(), searchMaxDays.value)
    if (target != null && target[0] === range[0] && target[1] === range[1]) return preset.key
  }
  return ''
})

function applyPresetRange(key: string) {
  const range = presetSessionSearchRange(key, new Date(), searchMaxDays.value)
  if (range == null) return
  dateRange.value = range
  onFilterChange()
}

function validDateRange(): [string, string] | null {
  return isValidSessionSearchRange(dateRange.value, searchMaxDays.value) ? dateRange.value : null
}

function submitSearch() {
  if (debounceTimer != null) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  const kw = keyword.value.trim()
  if (!kw || status.value === 'loading') return
  const range = validDateRange()
  if (range == null) {
    invalidatePending()
    results.value = []
    truncated.value = false
    activeIndex.value = 0
    errorTip.value = rangeErrorTip.value
    status.value = 'error'
    return
  }
  void runSearch(kw, range)
}

function scheduleSearch() {
  if (debounceTimer != null) clearTimeout(debounceTimer)
  const kw = keyword.value.trim()
  if (!kw) {
    invalidatePending()
    results.value = []
    truncated.value = false
    activeIndex.value = 0
    errorTip.value = ''
    status.value = 'idle'
    return
  }
  const range = validDateRange()
  if (range == null) {
    invalidatePending()
    results.value = []
    truncated.value = false
    activeIndex.value = 0
    errorTip.value = rangeErrorTip.value
    status.value = 'error'
    return
  }
  requestSeq++
  abortController?.abort()
  abortController = null
  results.value = []
  truncated.value = false
  activeIndex.value = 0
  errorTip.value = ''
  status.value = 'loading'
  debounceTimer = window.setTimeout(() => { void runSearch(kw, range) }, 300)
}

async function runSearch(kw: string, range: [string, string]) {
  const seq = ++requestSeq
  abortController?.abort()
  const controller = new AbortController()
  abortController = controller
  results.value = []
  truncated.value = false
  activeIndex.value = 0
  errorTip.value = ''
  status.value = 'loading'
  try {
    const result = await searchSessions(kw, {
      signal: controller.signal,
      agentId: agentId.value,
      dateFrom: range[0],
      dateTo: range[1],
      sessionType: sessionType.value || null,
    })
    if (seq !== requestSeq) return
    results.value = result.items ?? []
    truncated.value = result.truncated ?? false
    status.value = results.value.length > 0 ? 'results' : 'empty'
  } catch {
    if (seq !== requestSeq) return
    if (controller.signal.aborted) return
    status.value = 'error'
  }
}

function onPanelKeydown(e: KeyboardEvent) {
  const len = flatHits.value.length
  if (e.key === 'ArrowDown') {
    if (len > 0) {
      e.preventDefault()
      activeIndex.value = (activeIndex.value + 1) % len
    }
  } else if (e.key === 'ArrowUp') {
    if (len > 0) {
      e.preventDefault()
      activeIndex.value = (activeIndex.value - 1 + len) % len
    }
  } else if (e.key === 'Enter') {
    if (status.value === 'results') {
      const row = flatHits.value[activeIndex.value]
      if (row) {
        e.preventDefault()
        void handleJump(row.group, row.hit)
        return
      }
    }
    e.preventDefault()
    submitSearch()
  } else if (e.key === 'Escape') {
    isOpen.value = false
  }
}

watch(activeIndex, async () => {
  await nextTick()
  const active = resultsRef.value?.querySelector<HTMLElement>('.search-result-item.active')
  active?.scrollIntoView({ block: 'nearest' })
})

/** 跳转成功后焦点回归搜索触发按钮（Tab 从搜索入口继续，而非文档头重走）；`!rootId` 早退不经过此处。 */
function restoreFocus() {
  searchToggleRef.value?.focus()
}

async function handleJump(group: MessageSearchGroup, hit: MessageSearchHit) {
  isOpen.value = false
  // 焦点交接让位窗口（composables/searchJumpFocus.ts）：同页边路分支的联动聚焦
  // （openSideTaskTabFor 到 await router.replace 之间运行）先于 restoreFocus，须在窗口内
  // 拦截；finally 保证 !rootId 早退也关闭窗口。跨页路径的联动（网络往返后）由
  // 「焦点停驻触发按钮」判定让位。
  beginSearchJumpFocusWindow()
  try {
    const locateQuery = {
      locateMessageId: String(hit.messageId),
      locateSessionId: String(group.sessionId),
    }
    if (group.sessionType === 'SIDE_TASK') {
      const rootId = String(group.rootSessionId ?? group.parentSessionId ?? '')
      if (!rootId) return
      sessionStore.addSideTask(rootId, {
        id: group.sessionId,
        title: group.title || '任务',
        phase: (group.phase || 'IDLE') as TaskPhase,
      })
      const target = `/tasks/${rootId}`
      if (route.path === target) {
        openSideTaskTabFor(rootId, group.sessionId, group.title || '任务')
        await router.replace({ path: target, query: { ...route.query, ...locateQuery } })
      } else {
        await router.push({ path: target, query: locateQuery })
        openSideTaskTabFor(rootId, group.sessionId, group.title || '任务')
      }
    } else {
      await router.push({ path: `/tasks/${group.sessionId}`, query: locateQuery })
    }
    // 两条分支的路由操作都成功完成才走到这里（唯一早退分支在其前）
    restoreFocus()
  } finally {
    endSearchJumpFocusWindow()
  }
}

function formatRelativeTime(value?: string | null): string {
  if (!value) return ''
  const t = new Date(value).getTime()
  if (Number.isNaN(t)) return ''
  const diff = Date.now() - t
  if (diff < 60_000) return '刚刚'
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 60) return `${minutes}分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}天前`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months}个月前`
  return `${Math.floor(months / 12)}年前`
}

function toggle() {
  isOpen.value = !isOpen.value
}

onUnmounted(() => { invalidatePending() })

// 登记触发按钮供焦点交接判定（composables/searchJumpFocus.ts）；卸载时注销
onMounted(() => { registerSearchJumpFocusTarget(searchToggleRef.value) })
onUnmounted(() => { registerSearchJumpFocusTarget(null) })

defineExpose({ toggle, open: openSearch })
</script>

<style scoped>
.search-toggle {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: var(--aw-radius-xs);
  cursor: pointer;
  color: var(--aw-nav-text-muted);
  transition: color 0.15s, background 0.15s;
  position: relative;
}

@media (pointer: coarse) {
  .search-toggle::before {
    content: '';
    position: absolute;
    inset: 50% auto auto 50%;
    width: 44px;
    height: 44px;
    transform: translate(-50%, -50%);
  }
}

.search-toggle:hover {
  color: var(--aw-nav-text);
  background: rgba(0, 0, 0, 0.06);
}

[data-theme="dark"] .search-toggle:hover {
  background: rgba(255, 255, 255, 0.08);
}
</style>

<style>
/* ElDialog 内容 teleport 到 body，需用非 scoped 样式 */
.session-search-overlay.el-overlay {
  display: flex;
  align-items: center;
  justify-content: center;
}

.session-search-overlay .el-overlay-dialog {
  position: static;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  padding: 24px 16px;
  overflow: auto;
}

.session-search-dialog.el-dialog {
  max-height: min(720px, calc(100vh - 48px));
  margin: 0;
  padding: 0;
  overflow: hidden;
  border-radius: 16px;
  box-shadow: 0 24px 80px rgba(0, 0, 0, 0.22);
}

.session-search-dialog .el-dialog__header {
  margin: 0;
  padding: 22px 24px 16px;
}

.session-search-dialog .el-dialog__body {
  padding: 0 24px 24px;
}

.session-search-dialog .search-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
}

.session-search-dialog .search-header h2 {
  margin: 0;
  color: var(--aw-ink);
  font-size: 20px;
  line-height: 1.4;
}

.session-search-dialog .search-header p {
  margin: 4px 0 0;
  color: var(--aw-ink-muted-48);
  font-size: 13px;
}

.session-search-dialog .search-close {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 0;
  border-radius: 8px;
  color: var(--aw-ink-muted-48);
  background: transparent;
  cursor: pointer;
  position: relative;
}

/* 触屏命中泡 44px（照抄同文件 .search-toggle 既有模式；仅 pointer: coarse 生效） */
@media (pointer: coarse) {
  .session-search-dialog .search-close::before {
    content: '';
    position: absolute;
    left: 50%;
    top: 50%;
    width: 44px;
    height: 44px;
    transform: translate(-50%, -50%);
  }
}

.session-search-dialog .search-close:hover {
  color: var(--aw-ink);
  background: var(--aw-surface-hover);
}

.session-search-dialog .search-panel {
  min-width: 0;
}

.session-search-dialog .search-query {
  display: flex;
  align-items: center;
  gap: 8px;
}

.session-search-dialog .search-input {
  flex: 1;
  min-width: 0;
}

.session-search-dialog .search-submit {
  flex-shrink: 0;
  height: 40px;
  padding: 0 16px;
  border: 0;
  border-radius: 8px;
  background: var(--aw-primary, var(--el-color-primary));
  color: #fff;
  font: inherit;
  font-size: 14px;
  cursor: pointer;
}

.session-search-dialog .search-submit:disabled {
  opacity: 0.45;
  cursor: default;
}

.session-search-dialog .search-submit:not(:disabled):hover {
  filter: brightness(1.05);
}

.session-search-dialog .search-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-height: 38px;
  color: var(--aw-ink-muted-48);
  font-size: 12px;
}

.session-search-dialog .search-summary-main {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.session-search-dialog .search-truncated {
  color: var(--aw-warning, #b7791f);
}

.session-search-dialog .search-shortcuts {
  display: flex;
  align-items: center;
  gap: 5px;
}

.session-search-dialog kbd {
  min-width: 20px;
  padding: 1px 5px;
  border: 1px solid var(--aw-border);
  border-radius: 5px;
  color: var(--aw-ink-muted-80);
  background: var(--aw-surface-hover);
  font: inherit;
  text-align: center;
}

.session-search-dialog .search-body {
  max-height: min(440px, calc(100vh - 260px));
  overflow-y: auto;
  border: 1px solid var(--aw-border);
  border-radius: 12px;
}

.session-search-dialog .search-tip {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--aw-ink-muted-48);
  font-size: 13px;
  text-align: center;
  padding: 24px;
}

.session-search-dialog .search-results {
  list-style: none;
  margin: 0;
  padding: 8px;
}

.session-search-dialog .search-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}

.session-search-dialog .search-filter {
  width: 160px;
}

.session-search-dialog .search-filter-date {
  width: 260px;
}

.session-search-dialog .search-type {
  display: inline-flex;
  border: 1px solid var(--aw-border);
  border-radius: 8px;
  overflow: hidden;
}

.session-search-dialog .search-type button {
  border: 0;
  background: transparent;
  padding: 6px 10px;
  cursor: pointer;
  color: var(--aw-ink-muted-80);
  font: inherit;
  font-size: 12px;
}

.session-search-dialog .search-type button.on {
  background: var(--aw-surface-hover);
  color: var(--aw-ink);
}

.session-search-dialog .search-presets {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}

.session-search-dialog .search-preset {
  border: 1px solid var(--aw-border);
  background: transparent;
  padding: 4px 12px;
  border-radius: 999px;
  cursor: pointer;
  color: var(--aw-ink-muted-80);
  font: inherit;
  font-size: 12px;
  line-height: 1.4;
  transition: color 0.15s, border-color 0.15s, background 0.15s;
}

.session-search-dialog .search-preset:hover {
  color: var(--aw-ink);
  border-color: var(--aw-ink-muted-48);
}

.session-search-dialog .search-preset.on {
  border-color: var(--aw-primary, var(--el-color-primary));
  color: var(--aw-primary, var(--el-color-primary));
  background: color-mix(in srgb, var(--aw-primary, var(--el-color-primary)) 10%, transparent);
}

.session-search-dialog .search-group-head,
.session-search-dialog .search-result-item {
  width: 100%;
  text-align: left;
  border: 0;
  background: transparent;
  font: inherit;
}

.session-search-dialog .search-group-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px 0;
}

.session-search-dialog .result-agent,
.session-search-dialog .result-count {
  flex-shrink: 0;
  font-size: 12px;
  color: var(--aw-ink-muted-48);
}

.session-search-dialog .search-result-item {
  padding: 13px 14px;
  border-radius: 9px;
  cursor: pointer;
}

.session-search-dialog .search-result-item.active,
.session-search-dialog .search-result-item:hover {
  background: var(--aw-surface-hover);
}

.session-search-dialog .result-line1 {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.session-search-dialog .result-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--aw-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
  min-width: 0;
}

.session-search-dialog .result-tag {
  flex-shrink: 0;
}

.session-search-dialog .result-time {
  flex-shrink: 0;
  font-size: 12px;
  color: var(--aw-ink-muted-48);
}

.session-search-dialog .result-snippet {
  margin-top: 6px;
  font-size: 13px;
  line-height: 1.55;
  color: var(--aw-ink-muted-80);
  word-break: break-all;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.session-search-dialog .snippet-hit {
  background: rgba(255, 193, 7, 0.35);
  color: var(--aw-ink);
  border-radius: 2px;
  padding: 0 1px;
}

/* 手机/安卓：弹窗整体作为唯一滚动容器，避免限高裁切与嵌套滚动。 */
@media (max-width: 768px), (pointer: coarse) {
  .session-search-overlay .el-overlay-dialog {
    align-items: flex-start;
    padding: 12px;
  }

  .session-search-dialog.el-dialog {
    max-height: calc(100vh - 24px);
    max-height: calc(100dvh - 24px);
    overflow-x: hidden;
    overflow-y: auto;
    -webkit-overflow-scrolling: touch;
    overscroll-behavior: contain;
  }

  .session-search-dialog .search-body {
    max-height: none;
    overflow: visible;
  }

  /* 标题/内边距紧凑化：小屏上给筛选区留出更多可视空间 */
  .session-search-dialog .el-dialog__header {
    padding: 16px 16px 10px;
  }

  .session-search-dialog .el-dialog__body {
    padding: 0 16px 16px;
  }

  .session-search-dialog .search-header {
    gap: 12px;
  }

  .session-search-dialog .search-header h2 {
    font-size: 17px;
  }

  /* 筛选控件独占一行自适应拉伸，不与触发器挤在一行 */
  .session-search-dialog .search-filter,
  .session-search-dialog .search-filter-date {
    width: 100%;
  }

  .session-search-dialog .search-type {
    width: 100%;
  }

  .session-search-dialog .search-type button {
    flex: 1;
    padding: 9px 10px;
    font-size: 13px;
  }

  /* 快捷区间 chips：触屏加大命中面积 */
  .session-search-dialog .search-preset {
    padding: 7px 14px;
    font-size: 13px;
  }
}

/* 会话搜索日期面板：单月模式（single-panel）下兜底宽度，防任何外层缩放/视口比 322px 还窄 */
.session-search-date-popper.el-picker__popper {
  max-width: calc(100vw - 24px);
}

.session-search-date-popper .el-date-range-picker.single-panel {
  width: min(322px, calc(100vw - 24px));
}

.session-search-date-popper .el-date-range-picker.single-panel .el-picker-panel__body {
  min-width: 0;
}

.session-search-date-popper .el-date-range-picker.single-panel .el-picker-panel__content {
  width: min(292px, calc(100vw - 54px));
}

</style>
