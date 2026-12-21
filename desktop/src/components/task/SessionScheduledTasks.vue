<template>
  <div class="session-scheduled-tasks">
    <div v-if="loading && sortedTasks.length === 0" class="auto-skeleton">
      <div class="skeleton-line"></div>
      <div class="skeleton-line short"></div>
    </div>

    <div v-else-if="error && sortedTasks.length === 0" class="auto-error">
      <span>定时任务加载失败</span>
      <button type="button" class="auto-link-btn" @click="emit('refresh')">重试</button>
    </div>

    <div v-else-if="sortedTasks.length === 0" class="auto-empty">
      <span class="auto-empty-text">本会话暂无绑定定时任务</span>
      <button type="button" class="auto-link-btn" @click="emit('manage')">
        管理全部
        <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <path d="M4 8L8 4M8 4H4.75M8 4V7.25" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
    </div>

    <div v-else class="auto-list">
      <article
        v-for="task in sortedTasks"
        :key="task.id"
        class="sched-card"
        :class="{ 'is-finished': isFinished(task), 'is-expanded': expandedId === task.id }"
      >
        <div class="sched-head" role="button" tabindex="0" :aria-expanded="expandedId === task.id" @click="toggleExpand(task.id)" @keydown.enter.prevent="toggleExpand(task.id)" @keydown.space.prevent="toggleExpand(task.id)">
          <span class="status-dot" :class="statusTone(task)" aria-hidden="true"></span>
          <span class="sched-name" :title="task.name">{{ task.name }}</span>
          <span class="mini-pill" :class="`tone-${statusTone(task)}`">{{ taskStateLabel(task) }}</span>
        </div>

        <div class="sched-schedule">
          <code class="cron-chip" :title="task.cronExpression">{{ task.cronExpression }}</code>
          <span v-if="!isFinished(task) && task.nextFireTime" class="schedule-time" :title="`下次触发：${task.nextFireTime}`">
            下次 {{ formatCompactDateTime(task.nextFireTime) }}
          </span>
          <span v-else-if="isFinished(task) && task.finishedAt" class="schedule-time">
            完结 {{ formatCompactDateTime(task.finishedAt) }}
          </span>
        </div>

        <div v-if="task.lastExecutionStatus || task.fireCount > 0 || (task.consecutiveFailures ?? 0) > 0" class="sched-telemetry">
          <span v-if="task.lastExecutionStatus" class="exec-badge" :class="`exec-${task.lastExecutionStatus.toLowerCase()}`">
            上次{{ execStatusLabel(task.lastExecutionStatus) }}
          </span>
          <span v-if="task.fireCount > 0" class="telemetry-muted">已触发 {{ task.fireCount }} 次</span>
          <span v-if="(task.consecutiveFailures ?? 0) > 0" class="fail-chip">连败 {{ task.consecutiveFailures }} 次</span>
        </div>

        <div class="sched-actions">
          <button
            v-if="!isFinished(task)"
            type="button"
            class="micro-btn"
            :disabled="togglingIds.has(task.id)"
            :aria-label="task.status === 'ACTIVE' ? '暂停定时任务' : '启用定时任务'"
            :title="task.status === 'ACTIVE' ? '暂停定时任务' : '启用定时任务'"
            @click.stop="handleToggle(task)"
          >
            <el-icon :size="12"><VideoPause v-if="task.status === 'ACTIVE'" /><VideoPlay v-else /></el-icon>
            <span>{{ task.status === 'ACTIVE' ? '暂停' : '启用' }}</span>
          </button>

          <el-popconfirm
            title="立即在当前会话执行一次？不影响下次计划时间"
            width="240"
            confirm-button-text="执行"
            cancel-button-text="取消"
            @confirm="handleRunNow(task)"
          >
            <template #reference>
              <button
                type="button"
                class="micro-btn micro-btn-primary"
                :disabled="runningIds.has(task.id)"
                aria-label="立即执行定时任务"
                title="立即执行一次"
                @click.stop
              >
                <el-icon :size="12"><CaretRight /></el-icon>
                <span>{{ runningIds.has(task.id) ? '触发中' : '执行' }}</span>
              </button>
            </template>
          </el-popconfirm>

          <button
            type="button"
            class="micro-btn"
            aria-label="编辑定时任务"
            title="编辑定时任务"
            @click.stop="openEdit(task)"
          >
            <el-icon :size="12"><Edit /></el-icon>
            <span>编辑</span>
          </button>

          <button
            type="button"
            class="micro-btn micro-btn-icon"
            :class="{ active: expandedId === task.id }"
            :aria-label="expandedId === task.id ? '收起任务详情与运行记录' : '展开任务详情与运行记录'"
            :title="expandedId === task.id ? '收起详情' : '详情与运行记录'"
            @click.stop="toggleExpand(task.id)"
          >
            <el-icon :size="12"><Tickets /></el-icon>
          </button>
        </div>

        <div v-if="expandedId === task.id" class="sched-detail">
          <div v-if="task.prompt" class="detail-prompt" :title="task.prompt">{{ task.prompt }}</div>
          <div class="detail-runs-head">
            <span>最近运行</span>
            <button
              type="button"
              class="detail-refresh-btn"
              :disabled="runsLoading[task.id]"
              aria-label="刷新运行记录"
              title="刷新运行记录"
              @click.stop="loadRuns(task.id)"
            >
              <el-icon :size="11" :class="{ 'is-spinning': runsLoading[task.id] }"><Refresh /></el-icon>
            </button>
          </div>
          <div v-if="runsLoading[task.id] && !(runsByTask[task.id]?.length)" class="detail-empty">加载中…</div>
          <div v-else-if="!(runsByTask[task.id]?.length)" class="detail-empty">暂无运行记录</div>
          <div v-else class="runs-list">
            <div v-for="run in runsByTask[task.id]" :key="run.id" class="run-item">
              <span class="run-time">{{ formatCompactDateTime(run.fireTime) }}</span>
              <span class="run-status" :class="`exec-${run.status.toLowerCase()}`">{{ runBadge(run) }}</span>
              <span v-if="run.attempt === 0" class="run-tag">手动</span>
              <span v-else-if="run.attempt > 1" class="run-tag">第{{ run.attempt }}次</span>
              <span v-if="run.durationMs != null" class="run-dur">{{ formatDuration(run.durationMs) }}</span>
              <span v-if="run.errorSummary" class="run-err" :title="run.errorSummary">{{ run.errorSummary }}</span>
            </div>
          </div>
        </div>
      </article>
    </div>

    <ScheduledTaskEditDialog
      v-model="editVisible"
      :task="editingTask"
      @saved="handleSaved"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { CaretRight, Edit, Refresh, Tickets, VideoPause, VideoPlay } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import {
  listScheduledTaskRuns,
  runScheduledTaskNow,
  setScheduledTaskStatus,
  type SessionScheduledTaskRunView,
  type SessionScheduledTaskView,
} from '../../api'
import ScheduledTaskEditDialog from '../ScheduledTaskEditDialog.vue'
import type { ScheduledTask } from '../../composables/useScheduledTasks'
import { formatCompactDateTime, sortSessionScheduledTasks } from '../../utils/sessionAutomation'

const props = defineProps<{
  tasks: SessionScheduledTaskView[]
  loading?: boolean
  error?: boolean
}>()

const emit = defineEmits<{
  refresh: []
  'task-updated': [task: SessionScheduledTaskView]
  manage: []
}>()

const sortedTasks = computed(() => sortSessionScheduledTasks(props.tasks))

const expandedId = ref<number | null>(null)
const togglingIds = ref<Set<number>>(new Set())
const runningIds = ref<Set<number>>(new Set())
const runsByTask = reactive<Record<number, SessionScheduledTaskRunView[]>>({})
const runsLoading = reactive<Record<number, boolean>>({})

const editingTask = ref<ScheduledTask | null>(null)
const editVisible = computed({
  get: () => editingTask.value != null,
  set: (v: boolean) => {
    if (!v) editingTask.value = null
  },
})

function isFinished(task: SessionScheduledTaskView): boolean {
  return Number(task.finished) === 1
}

function statusTone(task: SessionScheduledTaskView): 'green' | 'amber' | 'muted' {
  if (isFinished(task)) return 'muted'
  return task.status === 'ACTIVE' ? 'green' : 'amber'
}

function taskStateLabel(task: SessionScheduledTaskView): string {
  if (isFinished(task)) return '已完结'
  return task.status === 'ACTIVE' ? '启用中' : '已暂停'
}

function execStatusLabel(status: string): string {
  switch (status) {
    case 'COMPLETED': return '成功'
    case 'FAILED': return '失败'
    case 'SKIPPED': return '跳过'
    case 'CANCELLED': return '取消'
    case 'MISSED': return '错过'
    case 'RUNNING': return '运行中'
    case 'QUEUED': return '排队中'
    default: return status
  }
}

function runBadge(run: SessionScheduledTaskRunView): string {
  if (run.status === 'RUNNING' && run.attempt > 1) return '重试中'
  if (run.status === 'FAILED' && run.nextRetryAt && Date.parse(run.nextRetryAt.replace(' ', 'T')) > Date.now()) {
    return '待重试'
  }
  return execStatusLabel(run.status)
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  return `${Math.floor(s / 60)}m${s % 60}s`
}

async function loadRuns(taskId: number) {
  runsLoading[taskId] = true
  try {
    runsByTask[taskId] = await listScheduledTaskRuns(taskId, 8)
  } catch {
    runsByTask[taskId] = []
  } finally {
    runsLoading[taskId] = false
  }
}

function toggleExpand(taskId: number) {
  if (expandedId.value === taskId) {
    expandedId.value = null
    return
  }
  expandedId.value = taskId
  void loadRuns(taskId)
}

async function handleToggle(task: SessionScheduledTaskView) {
  if (togglingIds.value.has(task.id) || isFinished(task)) return
  const nextStatus: 'ACTIVE' | 'PAUSED' = task.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE'
  const next = new Set(togglingIds.value)
  next.add(task.id)
  togglingIds.value = next
  try {
    const updated = await setScheduledTaskStatus(task.id, nextStatus)
    emit('task-updated', updated ?? { ...task, status: nextStatus })
    ElMessage.success(nextStatus === 'ACTIVE' ? '定时任务已启用' : '定时任务已暂停')
  } catch {
    // 拦截器已提示
  } finally {
    const settled = new Set(togglingIds.value)
    settled.delete(task.id)
    togglingIds.value = settled
  }
}

async function handleRunNow(task: SessionScheduledTaskView) {
  if (runningIds.value.has(task.id)) return
  const next = new Set(runningIds.value)
  next.add(task.id)
  runningIds.value = next
  try {
    await runScheduledTaskNow(task.id)
    ElMessage.success('已触发立即执行')
    expandedId.value = task.id
    void loadRuns(task.id)
    setTimeout(() => {
      if (expandedId.value === task.id) void loadRuns(task.id)
    }, 1500)
  } catch {
    // 拦截器已提示
  } finally {
    const settled = new Set(runningIds.value)
    settled.delete(task.id)
    runningIds.value = settled
  }
}

function openEdit(task: SessionScheduledTaskView) {
  editingTask.value = task as ScheduledTask
}

function handleSaved(updated: ScheduledTask) {
  emit('task-updated', updated as SessionScheduledTaskView)
}
</script>

<style scoped>
.session-scheduled-tasks {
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

.sched-card {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 10px;
  border-radius: 8px;
  border: 1px solid var(--panel-line);
  background: var(--panel-surface-subtle);
  transition: border-color var(--aw-motion-fast) ease, background-color var(--aw-motion-fast) ease;
}

.sched-card:hover {
  border-color: var(--panel-line-strong);
}

.sched-card.is-finished {
  opacity: 0.78;
}

.sched-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  cursor: pointer;
  border-radius: 4px;
}

.sched-head:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--aw-primary-ring);
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}

.status-dot.green { background: var(--panel-green); }
.status-dot.amber { background: var(--panel-amber); }
.status-dot.muted { background: var(--panel-muted-light); }

.sched-name {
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

.mini-pill.tone-muted {
  color: var(--panel-muted);
  background: var(--panel-hover);
}

.sched-schedule {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: var(--panel-text-meta);
  line-height: 1.3;
}

.cron-chip {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--panel-hover);
  color: var(--panel-ink-2);
  font-family: var(--aw-font-mono);
  font-size: var(--panel-text-micro);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.schedule-time {
  color: var(--panel-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.sched-telemetry {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: var(--panel-text-meta);
  line-height: 1.3;
}

.exec-badge {
  font-weight: 500;
}

.exec-completed { color: var(--panel-green); }
.exec-failed { color: var(--panel-red); }
.exec-skipped,
.exec-missed { color: var(--panel-amber); }
.exec-running,
.exec-queued { color: var(--panel-primary); }
.exec-cancelled { color: var(--panel-muted); }

.telemetry-muted {
  color: var(--panel-muted);
  font-variant-numeric: tabular-nums;
}

.fail-chip {
  padding: 0 5px;
  border-radius: 4px;
  background: var(--panel-red-soft);
  color: var(--panel-red);
  font-size: var(--panel-text-micro);
  font-weight: 500;
}

.sched-actions {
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
  transition: background-color var(--aw-motion-fast) ease, color var(--aw-motion-fast) ease, border-color var(--aw-motion-fast) ease;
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

.micro-btn-icon {
  margin-left: auto;
  width: 24px;
  padding: 0;
}

.micro-btn-icon.active {
  background: var(--panel-selected);
  color: var(--panel-primary);
}

.sched-detail {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px dashed var(--panel-line);
}

.detail-prompt {
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--panel-surface);
  border: 1px solid var(--panel-line);
  font-size: var(--panel-text-meta);
  line-height: 1.45;
  color: var(--panel-ink-2);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

.detail-runs-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: var(--panel-text-meta);
  font-weight: 600;
  color: var(--panel-muted);
}

.detail-refresh-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--panel-muted);
  cursor: pointer;
}

.detail-refresh-btn:hover:not(:disabled) {
  background: var(--panel-hover);
  color: var(--panel-ink);
}

.detail-empty {
  font-size: var(--panel-text-meta);
  color: var(--panel-muted);
  padding: 2px 0;
}

.runs-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.run-item {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  padding: 3px 5px;
  border-radius: 5px;
  background: var(--panel-surface);
  font-size: var(--panel-text-meta);
  line-height: 1.3;
}

.run-time {
  color: var(--panel-muted);
  font-variant-numeric: tabular-nums;
}

.run-status {
  font-weight: 550;
}

.run-tag {
  padding: 0 4px;
  border-radius: 3px;
  background: var(--panel-hover);
  color: var(--panel-muted);
  font-size: 10px;
}

.run-dur {
  margin-left: auto;
  color: var(--panel-muted);
  font-family: var(--aw-font-mono);
  font-size: var(--panel-text-micro);
}

.run-err {
  width: 100%;
  color: var(--panel-red);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.is-spinning {
  animation: sched-spin 0.9s linear infinite;
}

@keyframes sched-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
</style>
