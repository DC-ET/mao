import { ref, watch, type Ref } from 'vue'
import {
  listScheduledTasks,
  listSignalWatchers,
  type SessionScheduledTaskView,
  type SignalWatcherView,
} from '../api'
import { filterUnfinishedScheduledTasks, isScheduledTaskFinished } from '../utils/sessionAutomation'

export interface UseSessionAutomationResult {
  scheduledTasks: Ref<SessionScheduledTaskView[]>
  signalWatchers: Ref<SignalWatcherView[]>
  scheduledLoading: Ref<boolean>
  watchersLoading: Ref<boolean>
  scheduledError: Ref<boolean>
  watchersError: Ref<boolean>
  refreshAll: () => Promise<void>
  refreshScheduledTasks: () => Promise<void>
  refreshSignalWatchers: () => Promise<void>
  applyScheduledTaskUpdate: (updated: SessionScheduledTaskView) => void
  applySignalWatcherUpdate: (updated: SignalWatcherView) => void
}

/**
 * 当前会话关联的自动化能力（定时任务 + 信号哨兵）加载器。
 * - 按 sessionId 隔离，切换会话时使用代际号丢弃迟到响应，避免跨会话串数据；
 * - 两个接口相互独立，单侧失败不阻断另一侧展示。
 */
export function useSessionAutomation(
  sessionId: Ref<number | null>,
  enabled: Ref<boolean>,
): UseSessionAutomationResult {
  const scheduledTasks = ref<SessionScheduledTaskView[]>([])
  const signalWatchers = ref<SignalWatcherView[]>([])
  const scheduledLoading = ref(false)
  const watchersLoading = ref(false)
  const scheduledError = ref(false)
  const watchersError = ref(false)

  let scheduledGen = 0
  let watchersGen = 0

  async function refreshScheduledTasks(): Promise<void> {
    const sid = sessionId.value
    const gen = ++scheduledGen
    if (!enabled.value || sid == null) {
      scheduledTasks.value = []
      scheduledLoading.value = false
      scheduledError.value = false
      return
    }
    scheduledLoading.value = true
    scheduledError.value = false
    try {
      const rows = await listScheduledTasks({ sessionId: sid })
      if (gen !== scheduledGen) return
      scheduledTasks.value = filterUnfinishedScheduledTasks(rows)
    } catch {
      if (gen !== scheduledGen) return
      scheduledError.value = true
    } finally {
      if (gen === scheduledGen) scheduledLoading.value = false
    }
  }

  async function refreshSignalWatchers(): Promise<void> {
    const sid = sessionId.value
    const gen = ++watchersGen
    if (!enabled.value || sid == null) {
      signalWatchers.value = []
      watchersLoading.value = false
      watchersError.value = false
      return
    }
    watchersLoading.value = true
    watchersError.value = false
    try {
      const rows = await listSignalWatchers({ sessionId: sid })
      if (gen !== watchersGen) return
      signalWatchers.value = rows
    } catch {
      if (gen !== watchersGen) return
      watchersError.value = true
    } finally {
      if (gen === watchersGen) watchersLoading.value = false
    }
  }

  async function refreshAll(): Promise<void> {
    await Promise.all([refreshScheduledTasks(), refreshSignalWatchers()])
  }

  function applyScheduledTaskUpdate(updated: SessionScheduledTaskView) {
    const sid = sessionId.value
    if ((sid != null && Number(updated.sessionId) !== sid) || isScheduledTaskFinished(updated)) {
      scheduledTasks.value = scheduledTasks.value.filter((t) => t.id !== updated.id)
      return
    }
    const exists = scheduledTasks.value.some((t) => t.id === updated.id)
    scheduledTasks.value = exists
      ? scheduledTasks.value.map((t) => (t.id === updated.id ? updated : t))
      : [updated, ...scheduledTasks.value]
  }

  function applySignalWatcherUpdate(updated: SignalWatcherView) {
    const exists = signalWatchers.value.some((w) => w.id === updated.id)
    signalWatchers.value = exists
      ? signalWatchers.value.map((w) => (w.id === updated.id ? updated : w))
      : [updated, ...signalWatchers.value]
  }

  watch(
    [sessionId, enabled],
    ([nextSid, nextEnabled], [prevSid, prevEnabled] = [null, false]) => {
      // 切换会话或关闭时先清空旧会话残留，避免窗口期错显上一个会话的定时任务/哨兵
      if (nextSid !== prevSid || !nextEnabled) {
        scheduledTasks.value = []
        signalWatchers.value = []
        scheduledError.value = false
        watchersError.value = false
      }
      if (nextEnabled && nextSid != null) {
        if (nextSid !== prevSid || !prevEnabled) {
          void refreshAll()
        }
      } else {
        scheduledGen++
        watchersGen++
        scheduledLoading.value = false
        watchersLoading.value = false
      }
    },
    { immediate: true },
  )

  return {
    scheduledTasks,
    signalWatchers,
    scheduledLoading,
    watchersLoading,
    scheduledError,
    watchersError,
    refreshAll,
    refreshScheduledTasks,
    refreshSignalWatchers,
    applyScheduledTaskUpdate,
    applySignalWatcherUpdate,
  }
}
