import { computed, ref } from 'vue'
import { api, createScheduledTask } from '../api'
import type { ScheduledTaskCreatePayload } from '../api'
import type { ScheduledTaskEditFields } from '../utils/scheduledTaskEdit'

export interface ScheduledTask {
  id: number
  userId: number
  agentId: number
  sessionId: number
  name: string
  prompt: string
  cronExpression: string
  status: string
  once?: number | null
  lastFireTime: string | null
  lastExecutionStatus: string | null
  nextFireTime: string | null
  fireCount: number
  /** 后端 TINYINT（0/1）经 mysql2 直出为 number，勿按布尔声明——严格比较会漏判 */
  finished: number
  finishedAt: string | null
  consecutiveFailures?: number
  retryMax?: number
  retryIntervalMinutes?: number
  missedPolicy?: string | null
  createdAt: string
  updatedAt?: string
}

export interface ScheduledTaskRun {
  id: number
  taskId: number
  fireTime: string
  attempt: number
  status: string
  sessionId: number
  durationMs: number | null
  costMicros: number | null
  errorSummary: string | null
  nextRetryAt: string | null
}

const tasks = ref<ScheduledTask[]>([])
const loading = ref(false)
/** 启停请求 in-flight 的任务 id 集合：el-switch 据此禁用/显示 loading，防连点且互不影响其他任务 */
const togglingIds = ref<Set<number>>(new Set())
/** 立即执行请求 in-flight 的任务 id 集合：按钮 loading/禁用防连点（与 togglingIds 同模式） */
const runningIds = ref<Set<number>>(new Set())

export type ScheduledTaskBucket = 'enabled' | 'paused' | 'finished'

/**
 * 列表三档。完结优先于启停：已完结任务开关已禁用，不再按 ACTIVE/PAUSED 拆开。
 * 未完结且不是 ACTIVE（含 PAUSED，以及意外状态）归「已暂停」，避免和仍会触发的任务混在一档。
 */
export function scheduledTaskBucket(task: Pick<ScheduledTask, 'finished' | 'status'>): ScheduledTaskBucket {
  if (Number(task.finished) === 1) return 'finished'
  return task.status === 'ACTIVE' ? 'enabled' : 'paused'
}

/**
 * 启停成功后的列表反馈。
 * 重新启用且当前不在「启用中」时跟着任务切过去，否则行会从「已暂停」消失。
 * 暂停不切走：用户多半还要处理同一列表里的其它启用任务，只说明任务去了哪。
 */
export function statusToggleFeedback(
  fromTab: ScheduledTaskBucket,
  nextStatus: string,
): { tab: ScheduledTaskBucket | null; message: string | null } {
  if (nextStatus === 'ACTIVE') {
    if (fromTab === 'enabled') return { tab: null, message: null }
    return { tab: 'enabled', message: '任务已启用，已切换到启用中' }
  }
  if (fromTab === 'enabled') return { tab: null, message: '已暂停，可在「已暂停」查看' }
  return { tab: null, message: null }
}

/** 完结任务保存后重新排期：按保存后的启停切到对应档，避免停在「已完结」看着任务消失。 */
export function reactivationFeedback(
  task: Pick<ScheduledTask, 'finished' | 'status'>,
): { tab: 'enabled' | 'paused'; message: string } {
  const paused = scheduledTaskBucket(task) === 'paused'
  return {
    tab: paused ? 'paused' : 'enabled',
    message: paused ? '任务已重新激活，已切换到已暂停' : '任务已重新激活，已切换到启用中',
  }
}

const enabledTasks = computed(() => tasks.value.filter(t => scheduledTaskBucket(t) === 'enabled'))
const pausedTasks = computed(() => tasks.value.filter(t => scheduledTaskBucket(t) === 'paused'))
const finishedTasks = computed(() => tasks.value.filter(t => scheduledTaskBucket(t) === 'finished'))

export function useScheduledTasks() {

  async function fetchTasks() {
    loading.value = true
    try {
      const { data } = await api.get('/scheduled-tasks')
      tasks.value = Array.isArray(data) ? data : []
    } catch {
      // interceptor handles toast
    } finally {
      loading.value = false
    }
  }

  /** 成功返回 true。失败或同一任务仍在请求中返回 false，调用方不要据此切 Tab。 */
  async function toggleStatus(task: ScheduledTask): Promise<boolean> {
    if (togglingIds.value.has(task.id)) return false
    const newStatus = task.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE'
    const next = new Set(togglingIds.value)
    next.add(task.id)
    togglingIds.value = next
    try {
      await api.put(`/scheduled-tasks/${task.id}`, { status: newStatus })
      task.status = newStatus
      return true
    } catch {
      // interceptor handles toast
      return false
    } finally {
      const settled = new Set(togglingIds.value)
      settled.delete(task.id)
      togglingIds.value = settled
    }
  }

  const runsByTask = ref<Record<number, ScheduledTaskRun[]>>({})
  const runsLoading = ref<Record<number, boolean>>({})

  /**
   * 手动「立即执行」试跑一次：不改下次触发计划、不完结一次性任务（后端语义）。
   * 成功返回 true（后端同步返回触发凭据，执行异步进行）；失败由拦截器 toast，返回 false。
   */
  async function runNow(task: ScheduledTask): Promise<boolean> {
    if (runningIds.value.has(task.id)) return false
    const next = new Set(runningIds.value)
    next.add(task.id)
    runningIds.value = next
    try {
      await api.post(`/scheduled-tasks/${task.id}/run`)
      return true
    } catch {
      // interceptor handles toast
      return false
    } finally {
      const settled = new Set(runningIds.value)
      settled.delete(task.id)
      runningIds.value = settled
    }
  }

  async function fetchRuns(taskId: number) {
    runsLoading.value = { ...runsLoading.value, [taskId]: true }
    try {
      const { data } = await api.get(`/scheduled-tasks/${taskId}/runs`, { params: { limit: 20 } })
      runsByTask.value = { ...runsByTask.value, [taskId]: Array.isArray(data) ? data : [] }
    } catch {
      runsByTask.value = { ...runsByTask.value, [taskId]: [] }
    } finally {
      runsLoading.value = { ...runsLoading.value, [taskId]: false }
    }
  }

  async function deleteTask(id: number) {
    try {
      await api.delete(`/scheduled-tasks/${id}`)
      tasks.value = tasks.value.filter(t => t.id !== id)
    } catch {
      // interceptor handles toast
    }
  }

  /**
   * 任务详情：对话框打开时拉取，用于对抗多写入方竞态（Agent 的 update_scheduled_task
   * 与面板编辑可能改同一任务，列表数据可能已过时）。失败返回 null，由调用方决定提示。
   */
  async function fetchTaskDetail(id: number): Promise<ScheduledTask | null> {
    try {
      const { data } = await api.get(`/scheduled-tasks/${id}`)
      return data
    } catch {
      // interceptor handles toast
      return null
    }
  }

  /**
   * 全字段保存（编辑对话框）。载荷由 utils/scheduledTaskEdit.buildUpdatePayload 构造，
   * 刻意不含 status：误传 status:'ACTIVE' 会触发后端 enabling 跃迁清零连续失败计数。
   * 成功后以响应体整体替换列表行（保持与其它列同样的不可变更换），返回最新任务。
   */
  async function updateTask(id: number, fields: ScheduledTaskEditFields): Promise<ScheduledTask | null> {
    try {
      const { data } = await api.put(`/scheduled-tasks/${id}`, fields)
      tasks.value = tasks.value.map(t => (t.id === id ? data : t))
      return data
    } catch {
      // interceptor handles toast
      return null
    }
  }

  /**
   * 新建定时任务（设置页新建对话框）。成功后把返回的完整行插入共享列表顶部，
   * 设置页的 enabledTasks 随之刷新；失败返回 null（拦截器已 toast）。
   */
  async function createTask(payload: ScheduledTaskCreatePayload): Promise<ScheduledTask | null> {
    try {
      const created = await createScheduledTask(payload)
      const task = created as ScheduledTask
      tasks.value = [task, ...tasks.value.filter((t) => t.id !== task.id)]
      return task
    } catch {
      // interceptor handles toast
      return null
    }
  }

  function formatNextFire(time: string | null): string {
    if (!time) return '-'
    try {
      const d = new Date(time)
      return d.toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      })
    } catch {
      return time
    }
  }

  function runBadge(run: ScheduledTaskRun): string {
    if (run.status === 'RUNNING' && run.attempt > 1) return '重试中'
    if (run.status === 'FAILED' && run.nextRetryAt && Date.parse(run.nextRetryAt.replace(' ', 'T')) > Date.now()) return '待重试'
    // 文案与 statusLabel / admin task-display.ts 保持一致：同一个状态在「执行记录」徽标和
    // 「上次执行」列里必须长得一样，QUEUED 尤其不能一处「排队」一处「排队中」。
    switch (run.status) {
      case 'COMPLETED': return '成功'
      case 'FAILED': return '失败'
      case 'SKIPPED': return '跳过'
      case 'CANCELLED': return '取消'
      case 'MISSED': return '错过'
      case 'QUEUED': return '排队中'
      case 'RUNNING': return '运行中'
      default: return run.status
    }
  }

  function formatDuration(ms: number | null): string {
    if (ms == null) return '—'
    if (ms < 1000) return `${ms} 毫秒`
    const seconds = Math.round(ms / 1000)
    if (seconds < 60) return `${seconds} 秒`
    return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
  }

  function formatCost(costMicros: number | null): string {
    if (costMicros == null) return '—'
    return (costMicros / 1_000_000).toLocaleString('zh-CN', { maximumFractionDigits: 4 })
  }

  /** 「上次执行」状态汉化。取值需与后端 lastExecutionStatus 一致（含 CANCELLED / MISSED / RUNNING）。 */
  function statusLabel(status: string): string {
    switch (status) {
      case 'COMPLETED': return '成功'
      case 'FAILED': return '失败'
      case 'SKIPPED': return '跳过'
      case 'CANCELLED': return '取消'
      case 'MISSED': return '错过'
      case 'RUNNING': return '运行中'
      case 'QUEUED': return '排队中'
      default: return '-'
    }
  }

  function formatFinishedAt(time: string | null): string {
    if (!time) return '-'
    try {
      const d = new Date(time)
      return d.toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      })
    } catch {
      return time
    }
  }

  return {
    tasks,
    enabledTasks,
    pausedTasks,
    finishedTasks,
    loading,
    togglingIds,
    runningIds,
    fetchTasks,
    toggleStatus,
    runNow,
    deleteTask,
    fetchTaskDetail,
    updateTask,
    createTask,
    formatNextFire,
    formatFinishedAt,
    statusLabel,
    runsByTask,
    runsLoading,
    fetchRuns,
    runBadge,
    formatDuration,
    formatCost
  }
}
