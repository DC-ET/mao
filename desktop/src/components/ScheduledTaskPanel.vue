<template>
  <div class="scheduled-task-panel">
    <header class="page-header">
      <div class="header-copy">
        <h1 class="page-title">定时任务</h1>
        <p class="page-desc">
          按 Cron 计划在绑定会话中自动执行指令。可在会话里直接对 Agent 说出需求创建，也可在这里手动新建、启停、试跑与查看运行记录。
        </p>
      </div>
      <div class="header-actions">
        <button type="button" class="create-btn" @click="openCreate">
          <el-icon :size="14"><Plus /></el-icon>
          <span>新建定时任务</span>
        </button>
      </div>
    </header>

    <!-- 骨架加载态 -->
    <div v-if="loading" class="skeleton-list" aria-busy="true" aria-label="正在加载定时任务">
      <div v-for="n in 3" :key="n" class="skeleton-card">
        <div class="skeleton-head">
          <div class="skeleton-line skeleton-line-title" />
          <div class="skeleton-pill skeleton-pill-switch" />
        </div>
        <div class="skeleton-line skeleton-line-lg" />
        <div class="skeleton-footer">
          <div class="skeleton-pill" />
          <div class="skeleton-pill skeleton-pill-time" />
          <div class="skeleton-pill skeleton-pill-sm" />
        </div>
      </div>
    </div>

    <!-- 全局空态 -->
    <div v-else-if="tasks.length === 0" class="empty-state">
      <div class="empty-icon-wrap" aria-hidden="true">
        <el-icon :size="20"><AlarmClock /></el-icon>
      </div>
      <p class="empty-title">还没有定时任务</p>
      <p class="empty-desc">试试对 Agent 说：「每天早上 9 点帮我检查新股」</p>
      <button type="button" class="empty-action-btn is-primary" @click="openCreate">
        <el-icon :size="13"><Plus /></el-icon>
        <span>手动新建一个</span>
      </button>
    </div>

    <section v-else class="task-library" aria-label="定时任务列表">
      <div class="library-header">
        <div class="status-tabs" role="tablist" aria-label="按任务状态筛选">
          <button
            v-for="tab in statusTabs"
            :key="tab.value"
            type="button"
            role="tab"
            class="status-tab"
            :class="[`is-${tab.value}`, { active: activeTab === tab.value }]"
            :aria-selected="activeTab === tab.value"
            @click="activeTab = tab.value"
          >
            <span class="tab-dot" aria-hidden="true" />
            <span>{{ tab.label }}</span>
            <span class="tab-count">{{ tab.count }}</span>
          </button>
        </div>
        <span class="library-summary">共 {{ tasks.length }} 个任务</span>
      </div>

      <!-- 分组空态 -->
      <div v-if="currentTasks.length === 0" class="empty-state is-compact">
        <div class="empty-icon-wrap" aria-hidden="true">
          <el-icon :size="18"><Tickets /></el-icon>
        </div>
        <p class="empty-title">{{ emptyHint }}</p>
      </div>

      <div v-else class="task-list">
        <article
          v-for="task in currentTasks"
          :key="task.id"
          class="task-card"
          :class="`is-${stateOf(task)}`"
        >
          <!-- 头部：名称 + 状态 + 操作 -->
          <div class="task-head">
            <div class="task-title-wrap">
              <div class="task-name-row">
                <span class="task-name" :title="task.name">{{ task.name }}</span>
                <span class="state-pill" :class="`is-${stateOf(task)}`">
                  <span class="state-dot" aria-hidden="true" />
                  {{ stateLabel(task) }}
                </span>
                <span v-if="task.once" class="meta-badge">一次性</span>
                <span
                  v-if="task.status === 'PAUSED' && (task.consecutiveFailures ?? 0) > 0"
                  class="meta-badge is-danger"
                >
                  <el-icon :size="11"><WarningFilled /></el-icon>
                  连续失败 {{ task.consecutiveFailures }} 次
                </span>
              </div>
            </div>

            <div class="task-actions">
              <el-popconfirm
                title="立即在绑定会话中执行一次？不会改变原有的下次触发计划"
                width="270"
                @confirm="runTask(task)"
              >
                <template #reference>
                  <button
                    type="button"
                    class="action-btn is-accent"
                    :disabled="runningIds.has(task.id)"
                  >
                    <el-icon :size="12" :class="{ 'is-spinning': runningIds.has(task.id) }">
                      <Loading v-if="runningIds.has(task.id)" />
                      <VideoPlay v-else />
                    </el-icon>
                    <span>立即执行</span>
                  </button>
                </template>
              </el-popconfirm>
              <button type="button" class="action-btn" @click="openEdit(task)">
                <el-icon :size="12"><Edit /></el-icon>
                <span>编辑</span>
              </button>
              <el-popconfirm title="确认删除此定时任务？" @confirm="removeTask(task.id)">
                <template #reference>
                  <button type="button" class="action-btn is-danger">
                    <el-icon :size="12"><Delete /></el-icon>
                    <span>删除</span>
                  </button>
                </template>
              </el-popconfirm>
              <span class="control-divider" aria-hidden="true" />
              <el-switch
                :model-value="task.status === 'ACTIVE'"
                size="small"
                :loading="togglingIds.has(task.id)"
                :disabled="!!task.finished || togglingIds.has(task.id)"
                :aria-label="task.status === 'ACTIVE' ? '暂停定时任务' : '启用定时任务'"
                @change="onToggle(task)"
              />
            </div>
          </div>

          <!-- 指令内容 -->
          <div v-if="task.prompt" class="task-prompt" :title="task.prompt">
            <div class="task-prompt-text">{{ task.prompt }}</div>
          </div>

          <!-- 计划与执行信息 -->
          <div class="task-facts">
            <span class="fact">
              <el-icon :size="12" class="fact-icon"><Timer /></el-icon>
              <code class="cron-chip" :title="`Cron：${task.cronExpression}`">{{ task.cronExpression }}</code>
            </span>
            <span v-if="task.nextFireTime" class="fact">
              <el-icon :size="12" class="fact-icon"><Calendar /></el-icon>
              <span class="fact-label">下次</span>
              <span class="fact-value">{{ formatNextFire(task.nextFireTime) }}</span>
            </span>
            <span v-if="task.finishedAt" class="fact">
              <el-icon :size="12" class="fact-icon"><CircleCheck /></el-icon>
              <span class="fact-label">完结于</span>
              <span class="fact-value">{{ formatFinishedAt(task.finishedAt) }}</span>
            </span>
            <span v-if="task.lastExecutionStatus" class="fact">
              <span class="fact-label">上次执行</span>
              <span class="exec-pill" :class="execClass(task.lastExecutionStatus)">
                {{ statusLabel(task.lastExecutionStatus) }}
              </span>
              <span class="fact-muted">已触发 {{ task.fireCount }} 次</span>
            </span>
          </div>

          <!-- 底栏：可靠性策略 + 最近运行 -->
          <div class="task-footer">
            <div class="task-policy" title="失败重试 · 重试间隔 · 错过触发策略">
              <el-icon :size="12" class="fact-icon"><Setting /></el-icon>
              <template v-for="(chip, index) in chipsOf(task)" :key="index">
                <span v-if="index > 0" class="policy-sep">·</span>
                <span :class="{ 'policy-default': chip.isDefault }">{{ chip.text }}</span>
              </template>
            </div>
            <button
              type="button"
              class="runs-toggle"
              :aria-expanded="!!openRuns[task.id]"
              @click="toggleRuns(task.id)"
            >
              <span>{{ openRuns[task.id] ? '收起最近运行' : '最近运行' }}</span>
              <el-icon :size="11" class="runs-chevron" :class="{ expanded: openRuns[task.id] }">
                <ArrowRight />
              </el-icon>
            </button>
          </div>

          <div v-if="openRuns[task.id]" class="runs">
            <div v-if="runsLoading[task.id]" class="runs-empty">加载中…</div>
            <div v-else-if="!(runsByTask[task.id] || []).length" class="runs-empty">还没有运行记录</div>
            <template v-else>
              <button
                v-for="run in runsByTask[task.id] || []"
                :key="run.id"
                type="button"
                class="run-row"
                title="打开该次运行的会话"
                @click="openRunSession(run.sessionId)"
              >
                <span class="run-time">{{ formatNextFire(run.fireTime) }}</span>
                <span class="exec-pill" :class="runClass(run)">{{ runBadge(run) }}</span>
                <span v-if="run.attempt === 0" class="run-tag">手动</span>
                <span v-if="run.attempt > 1" class="run-tag">第 {{ run.attempt }} 次尝试</span>
                <span class="run-metric" title="耗时">{{ formatDuration(run.durationMs) }}</span>
                <span class="run-metric" title="费用">{{ formatCost(run.costMicros) }}</span>
                <span v-if="run.errorSummary" class="run-error" :title="run.errorSummary">{{ run.errorSummary }}</span>
                <el-icon :size="11" class="run-go"><TopRight /></el-icon>
              </button>
            </template>
          </div>
        </article>
      </div>
    </section>

    <ScheduledTaskEditDialog v-model="dialogVisible" :task="editingTask" @saved="onSaved" />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import {
  AlarmClock,
  ArrowRight,
  Calendar,
  CircleCheck,
  Delete,
  Edit,
  Loading,
  Plus,
  Setting,
  Tickets,
  Timer,
  TopRight,
  VideoPlay,
  WarningFilled
} from '@element-plus/icons-vue'
import { reactivationFeedback, statusToggleFeedback, useScheduledTasks } from '../composables/useScheduledTasks'
import type { ScheduledTask, ScheduledTaskBucket, ScheduledTaskRun } from '../composables/useScheduledTasks'
import { summarizeReliability, reactivatedAfterSave } from '../utils/scheduledTaskEdit'
import ScheduledTaskEditDialog from './ScheduledTaskEditDialog.vue'
import { useSessionStore } from '../stores/session'

const {
  tasks, enabledTasks, pausedTasks, finishedTasks, loading, togglingIds, runningIds, fetchTasks, toggleStatus, runNow, deleteTask,
  formatNextFire, formatFinishedAt, statusLabel, runsByTask, runsLoading, fetchRuns, runBadge, formatDuration, formatCost
} = useScheduledTasks()

const activeTab = ref<ScheduledTaskBucket>('enabled')
const statusTabs = computed<Array<{ value: ScheduledTaskBucket; label: string; count: number }>>(() => [
  { value: 'enabled', label: '启用中', count: enabledTasks.value.length },
  { value: 'paused', label: '已暂停', count: pausedTasks.value.length },
  { value: 'finished', label: '已完结', count: finishedTasks.value.length }
])
const currentTasks = computed(() => {
  if (activeTab.value === 'paused') return pausedTasks.value
  if (activeTab.value === 'finished') return finishedTasks.value
  return enabledTasks.value
})
const emptyHint = computed(() => {
  if (activeTab.value === 'paused') return '没有已暂停的任务'
  if (activeTab.value === 'finished') return '还没有已完结的任务'
  return '没有启用中的任务'
})
const openRuns = reactive<Record<number, boolean>>({})
const router = useRouter()
const sessionStore = useSessionStore()

type TaskState = 'active' | 'paused' | 'failing' | 'finished'

function stateOf(task: ScheduledTask): TaskState {
  if (task.finished) return 'finished'
  if (task.status === 'ACTIVE') return 'active'
  return (task.consecutiveFailures ?? 0) > 0 ? 'failing' : 'paused'
}

function stateLabel(task: ScheduledTask): string {
  if (task.finished) return '已完结'
  return task.status === 'ACTIVE' ? '启用中' : '已暂停'
}

function execClass(status: string): string {
  switch (status) {
    case 'COMPLETED': return 'is-success'
    case 'FAILED': return 'is-danger'
    case 'SKIPPED':
    case 'MISSED': return 'is-warning'
    case 'RUNNING':
    case 'QUEUED': return 'is-accent'
    default: return 'is-muted'
  }
}

function runClass(run: ScheduledTaskRun): string {
  const badge = runBadge(run)
  if (badge === '待重试' || badge === '重试中') return 'is-warning'
  return execClass(run.status)
}

/** 对话框可见态与编辑中的任务分开管理：editingTask 为 null 即新建态（不能再用它推导可见性）。 */
const dialogOpen = ref(false)
const editingTask = ref<ScheduledTask | null>(null)
const dialogVisible = computed({
  get: () => dialogOpen.value,
  set: (value: boolean) => {
    dialogOpen.value = value
    if (!value) editingTask.value = null
  },
})

function openCreate() {
  editingTask.value = null
  dialogOpen.value = true
}

function openEdit(task: ScheduledTask) {
  editingTask.value = task
  dialogOpen.value = true
}

/** 保存成功：新建时切到「启用中」看新任务；编辑时完结任务被重新激活则按启停切换。 */
function onSaved(updated: ScheduledTask) {
  const before = editingTask.value
  if (before == null) {
    activeTab.value = 'enabled'
    return
  }
  if (!reactivatedAfterSave(before, updated)) return
  const feedback = reactivationFeedback(updated)
  activeTab.value = feedback.tab
  ElMessage.info(feedback.message)
}

/** 启停成功后：重新启用切回「启用中」；暂停留在当前列表并说明去向。 */
async function onToggle(task: ScheduledTask) {
  const nextStatus = task.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE'
  const fromTab = activeTab.value
  if (!(await toggleStatus(task))) return
  const feedback = statusToggleFeedback(fromTab, nextStatus)
  if (feedback.tab) activeTab.value = feedback.tab
  if (feedback.message) ElMessage.info(feedback.message)
}

/** 删除前先收起编辑对话框：任务没了还开着编辑框会对着已删除 id 保存（技术方案 §7 C13）。 */
async function removeTask(id: number) {
  if (editingTask.value?.id === id) {
    dialogOpen.value = false
    editingTask.value = null
  }
  await deleteTask(id)
}

/** 手动「立即执行」：触发成功后自动展开「最近运行」并刷新；1.5s 后补一次刷新兜底运行行落库延迟。 */
async function runTask(task: ScheduledTask) {
  if (!(await runNow(task))) return
  ElMessage.success('已触发执行，结果可在「最近运行」查看')
  openRuns[task.id] = true
  await fetchRuns(task.id)
  setTimeout(() => { if (openRuns[task.id]) void fetchRuns(task.id) }, 1500)
}

/** P3 行内配置：三项当前值始终可见，默认值弱化。语义在 utils/scheduledTaskEdit.summarizeReliability（已单测）。 */
function chipsOf(task: ScheduledTask): Array<{ text: string; isDefault: boolean }> {
  const summary = summarizeReliability(task)
  return [
    { text: summary.retryText, isDefault: summary.retryDefault },
    { text: summary.intervalText, isDefault: summary.intervalDefault },
    { text: summary.missedText, isDefault: summary.missedDefault },
  ]
}

async function toggleRuns(taskId: number) {
  openRuns[taskId] = !openRuns[taskId]
  if (openRuns[taskId]) await fetchRuns(taskId)
}

async function openRunSession(sessionId: number) {
  const session = await sessionStore.fetchSession(String(sessionId))
  if (!session) {
    ElMessage.warning('关联会话已不存在，可能已被删除')
    return
  }
  sessionStore.setActiveSession(String(sessionId))
  await router.push(`/tasks/${sessionId}`)
}

onMounted(fetchTasks)
</script>

<style scoped>
.scheduled-task-panel {
  max-width: 820px;
  padding-bottom: 32px;
}

/* ── 页头 ── */
.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  margin-bottom: 20px;
}

.header-copy {
  min-width: 0;
  flex: 1;
}

.page-title {
  font-size: 20px;
  font-weight: 600;
  color: var(--aw-ink);
  margin: 0 0 6px;
  line-height: 1.3;
}

.page-desc {
  font-size: 13px;
  color: var(--aw-ink-muted);
  margin: 0;
  line-height: 1.6;
  max-width: 580px;
}

.header-actions {
  flex-shrink: 0;
  padding-top: 2px;
}

.create-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 14px;
  border: none;
  border-radius: var(--aw-radius-sm);
  background: var(--aw-primary);
  color: var(--aw-on-primary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  box-shadow: 0 1px 2px rgba(var(--aw-accent-rgb), 0.22);
  transition: background var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard),
    transform 0.1s;
}

.create-btn:hover {
  background: var(--aw-primary-focus);
  box-shadow: 0 2px 6px rgba(var(--aw-accent-rgb), 0.28);
}

/* ── 状态分段筛选 ── */
.library-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}

.status-tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  height: 34px;
  border-radius: var(--aw-radius-sm);
  background: var(--panel-bg);
  border: 1px solid var(--aw-divider-soft);
}

.status-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 11px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 12.5px;
  cursor: pointer;
  transition: color var(--aw-motion-fast) var(--aw-ease-standard),
    background var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard);
}

.status-tab:active {
  transform: none;
}

.status-tab:hover:not(.active) {
  color: var(--aw-ink);
}

.status-tab.active {
  background: var(--aw-surface);
  color: var(--aw-ink);
  font-weight: 500;
  box-shadow: var(--aw-shadow-card);
}

:global([data-theme="dark"]) .status-tab.active {
  background: var(--aw-surface-hover);
}

.tab-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--panel-muted-light);
}

.status-tab.is-enabled .tab-dot {
  background: var(--panel-green);
}

.status-tab.is-paused .tab-dot {
  background: var(--panel-amber);
}

.tab-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 17px;
  padding: 0 5px;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-hover);
  color: var(--aw-ink-muted-64);
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  line-height: 1;
}

.status-tab.active .tab-count {
  background: var(--panel-primary-soft);
  color: var(--panel-primary);
}

.library-summary {
  font-size: 12px;
  color: var(--panel-muted-light);
  font-variant-numeric: tabular-nums;
}

/* ── 骨架加载态 ── */
.skeleton-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.skeleton-card {
  padding: 15px 16px 13px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.skeleton-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.skeleton-line,
.skeleton-pill {
  border-radius: 4px;
  background: var(--panel-hover);
  animation: task-skeleton-pulse 1.5s ease-in-out infinite;
}

.skeleton-line-title {
  height: 15px;
  width: 32%;
}

.skeleton-line-lg {
  height: 34px;
  width: 100%;
  border-radius: var(--aw-radius-sm);
}

.skeleton-footer {
  display: flex;
  align-items: center;
  gap: 8px;
}

.skeleton-pill {
  height: 18px;
  width: 96px;
  border-radius: var(--aw-radius-pill);
}

.skeleton-pill-switch {
  width: 28px;
  height: 16px;
}

.skeleton-pill-sm {
  width: 60px;
}

.skeleton-pill-time {
  width: 120px;
}

@keyframes task-skeleton-pulse {
  0%, 100% {
    opacity: 0.55;
  }
  50% {
    opacity: 1;
  }
}

@media (prefers-reduced-motion: reduce) {
  .skeleton-line,
  .skeleton-pill {
    animation: none;
  }
}

/* ── 空态 ── */
.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 48px 20px;
  border: 1px dashed var(--aw-hairline);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface-pearl);
}

.empty-state.is-compact {
  padding: 36px 20px;
}

.empty-icon-wrap {
  width: 40px;
  height: 40px;
  border-radius: 11px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--panel-hover);
  color: var(--aw-ink-muted);
  margin-bottom: 12px;
}

.empty-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--aw-ink);
  line-height: 1.55;
}

.empty-desc {
  margin: 5px 0 0;
  font-size: 12px;
  color: var(--aw-ink-muted);
  line-height: 1.6;
}

.empty-action-btn {
  margin-top: 14px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 13px;
  border: 1px solid transparent;
  border-radius: var(--aw-radius-sm);
  background: var(--aw-primary);
  color: var(--aw-on-primary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard);
}

.empty-action-btn:hover {
  background: var(--aw-primary-focus);
}

/* ── 任务卡片 ── */
.task-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.task-card {
  position: relative;
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  padding: 13px 16px 11px 19px;
  transition: border-color var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard);
}

.task-card::before {
  content: '';
  position: absolute;
  left: 0;
  top: 12px;
  bottom: 12px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--panel-muted-light);
  opacity: 0.55;
  transition: opacity var(--aw-motion-fast) var(--aw-ease-standard);
}

.task-card.is-active::before {
  background: var(--panel-green);
}

.task-card.is-paused::before {
  background: var(--panel-amber);
}

.task-card.is-failing::before {
  background: var(--panel-red);
}

.task-card:hover {
  border-color: var(--aw-hairline);
  box-shadow: var(--aw-shadow-card);
}

.task-card:hover::before {
  opacity: 0.95;
}

.task-card.is-failing {
  border-color: color-mix(in srgb, var(--panel-red) 28%, var(--aw-divider-soft));
}

.task-card.is-finished {
  border-style: dashed;
  background: var(--aw-surface-pearl);
}

.task-card.is-finished .task-name,
.task-card.is-finished .task-prompt {
  color: var(--aw-ink-muted);
}

.task-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.task-title-wrap {
  min-width: 0;
  flex: 1;
}

.task-name-row {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  min-width: 0;
}

.task-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--aw-ink);
  line-height: 1.4;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}

.state-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 1px 8px;
  border-radius: var(--aw-radius-pill);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.6;
  flex-shrink: 0;
  background: var(--panel-hover);
  color: var(--panel-muted);
}

.state-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
}

.state-pill.is-active {
  background: var(--panel-green-soft);
  color: var(--panel-green);
}

.state-pill.is-paused,
.state-pill.is-failing {
  background: var(--panel-amber-soft);
  color: var(--panel-amber);
}

.meta-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 8px;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-hover);
  color: var(--panel-muted);
  font-size: 11px;
  line-height: 1.6;
  flex-shrink: 0;
}

.meta-badge.is-danger {
  background: var(--panel-red-soft);
  color: var(--panel-red);
  font-weight: 500;
}

/* ── 操作区 ── */
.task-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.action-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: none;
  border-radius: var(--aw-radius-xs);
  background: transparent;
  font-size: 12px;
  color: var(--aw-ink-muted);
  cursor: pointer;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard),
    color var(--aw-motion-fast) var(--aw-ease-standard);
}

.action-btn:hover:not(:disabled) {
  background: var(--panel-hover-strong);
  color: var(--aw-ink);
}

.action-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.action-btn.is-accent {
  color: var(--panel-primary);
}

.action-btn.is-accent:hover:not(:disabled) {
  background: var(--panel-primary-soft);
  color: var(--panel-primary);
}

.action-btn.is-danger:hover:not(:disabled) {
  background: var(--panel-red-soft);
  color: var(--panel-red);
}

.is-spinning {
  animation: task-spin 1s linear infinite;
}

@keyframes task-spin {
  to {
    transform: rotate(360deg);
  }
}

.control-divider {
  width: 1px;
  height: 14px;
  background: var(--aw-divider-soft);
  margin: 0 6px 0 4px;
}

/* ── 指令内容 ── */
.task-prompt {
  margin-top: 9px;
  padding: 8px 11px;
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface-pearl);
  border: 1px solid var(--aw-divider-soft);
  font-size: 12.5px;
  color: var(--aw-ink-muted-64);
  line-height: 1.6;
}

.task-prompt-text {
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.task-card.is-finished .task-prompt {
  background: transparent;
}

/* ── 计划与执行信息 ── */
.task-facts {
  display: flex;
  align-items: center;
  gap: 6px 16px;
  flex-wrap: wrap;
  margin-top: 10px;
  font-size: 12px;
  color: var(--aw-ink-muted);
}

.fact {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.fact-icon {
  color: var(--panel-muted-light);
  flex-shrink: 0;
}

.fact-label {
  color: var(--panel-muted-light);
}

.fact-value {
  color: var(--aw-ink-muted-64);
  font-variant-numeric: tabular-nums;
}

.fact-muted {
  color: var(--panel-muted-light);
  font-variant-numeric: tabular-nums;
}

.cron-chip {
  padding: 1px 7px;
  border-radius: var(--aw-radius-xs);
  background: var(--aw-surface-code);
  color: var(--aw-text-code);
  font-family: var(--aw-font-mono);
  font-size: 11.5px;
  line-height: 1.6;
  white-space: nowrap;
}

.exec-pill {
  display: inline-flex;
  align-items: center;
  padding: 0 7px;
  border-radius: var(--aw-radius-pill);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.7;
  flex-shrink: 0;
  background: var(--panel-hover);
  color: var(--panel-muted);
}

.exec-pill.is-success {
  background: var(--panel-green-soft);
  color: var(--panel-green);
}

.exec-pill.is-danger {
  background: var(--panel-red-soft);
  color: var(--panel-red);
}

.exec-pill.is-warning {
  background: var(--panel-amber-soft);
  color: var(--panel-amber);
}

.exec-pill.is-accent {
  background: var(--panel-primary-soft);
  color: var(--panel-primary);
}

/* ── 底栏 ── */
.task-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 10px;
  padding-top: 9px;
  border-top: 1px solid var(--aw-divider-soft);
}

.task-policy {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px;
  min-width: 0;
  font-size: 11.5px;
  color: var(--aw-ink-muted-64);
}

.task-policy .fact-icon {
  margin-right: 4px;
}

.policy-sep {
  margin: 0 5px;
  color: var(--panel-muted-light);
}

.policy-default {
  color: var(--panel-muted-light);
}

.runs-toggle {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 24px;
  padding: 0 8px;
  border: none;
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 12px;
  cursor: pointer;
  flex-shrink: 0;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard),
    color var(--aw-motion-fast) var(--aw-ease-standard);
}

.runs-toggle:hover {
  background: var(--panel-hover-strong);
  color: var(--aw-ink);
}

.runs-toggle:active {
  transform: none;
}

.runs-chevron {
  transition: transform var(--aw-motion-fast) var(--aw-ease-standard);
}

.runs-chevron.expanded {
  transform: rotate(90deg);
}

/* ── 最近运行 ── */
.runs {
  margin-top: 8px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface-pearl);
  overflow: hidden;
}

.runs-empty {
  padding: 12px 14px;
  font-size: 12px;
  color: var(--aw-ink-muted);
}

.run-row {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 10px;
  width: 100%;
  min-height: 34px;
  padding: 6px 12px;
  border: 0;
  border-bottom: 1px solid var(--aw-divider-soft);
  background: transparent;
  text-align: left;
  font-size: 12px;
  color: var(--aw-ink);
  cursor: pointer;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard);
}

.run-row:last-child {
  border-bottom: none;
}

.run-row:active {
  transform: none;
}

.run-row:hover {
  background: var(--panel-hover);
}

.run-time {
  min-width: 88px;
  color: var(--aw-ink-muted-64);
  font-variant-numeric: tabular-nums;
}

.run-tag {
  padding: 0 6px;
  border-radius: var(--aw-radius-xs);
  background: var(--panel-hover);
  color: var(--panel-muted);
  font-size: 11px;
  line-height: 1.7;
}

.run-metric {
  color: var(--panel-muted-light);
  font-variant-numeric: tabular-nums;
}

.run-error {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--panel-red);
}

.run-go {
  margin-left: auto;
  color: var(--panel-muted-light);
  opacity: 0;
  flex-shrink: 0;
  transition: opacity var(--aw-motion-fast) var(--aw-ease-standard);
}

.run-row:hover .run-go {
  opacity: 1;
}

@media (hover: none) {
  .run-go {
    opacity: 1;
  }
}

/* ── 响应式 ── */
@media (max-width: 640px) {
  .page-header {
    flex-direction: column;
    align-items: stretch;
    gap: 12px;
  }

  .header-actions {
    padding-top: 0;
  }

  .create-btn {
    width: 100%;
  }

  .library-header {
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
  }

  .status-tabs {
    width: 100%;
  }

  .status-tab {
    flex: 1;
    justify-content: center;
    padding: 0 6px;
  }

  .library-summary {
    display: none;
  }

  .task-head {
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
  }

  .task-actions {
    justify-content: flex-end;
    flex-wrap: wrap;
  }

  .task-footer {
    flex-direction: column;
    align-items: stretch;
    gap: 6px;
  }

  .runs-toggle {
    align-self: flex-end;
  }

  .run-row {
    flex-wrap: wrap;
  }
}
</style>
