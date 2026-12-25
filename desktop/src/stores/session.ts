import { defineStore } from 'pinia'
import { ref } from 'vue'
import { createSessionListModule } from './session/list'
import { createSessionListFilterModule } from './session/listFilter'
import { createMessageRuntimeModule } from './session/messages'
import { createSideTaskModule } from './session/sideTask'
import { createSubagentModule } from './session/subagent'
import { createTraceModule } from './session/trace'

export * from './session/types'

export const useSessionStore = defineStore('session', () => {
  /** 用户当前正在查看的边路任务 Tab（sideSessionId），未查看时为 null。由 useCenterTabs 维护。 */
  const viewingSideTaskId = ref<number | null>(null)

  function setViewingSideTask(sideSessionId: number | null) {
    viewingSideTaskId.value = sideSessionId
  }

  const sideTask = createSideTaskModule({ viewingSideTaskId })
  const subagent = createSubagentModule({
    getLivePhase: (sid) => messageRuntime.sessionPhases.value.get(sid),
  })
  const trace = createTraceModule()

  const list = createSessionListModule({
    sessionPendingApprovals: () => messageRuntime.sessionPendingApprovals,
    sessionPendingQuestions: () => messageRuntime.sessionPendingQuestions,
    sessionContextWindow: () => messageRuntime.sessionContextWindow,
    ctxSessionPhases: () => messageRuntime.sessionPhases,
    viewingSideTaskId,
    purgeSessionRuntime: (sid) => {
      messageRuntime.purgeSessionRuntime(sid)
      // 记录详情抽屉的正文缓存（工具参数 / 结果）随会话删除一起丢：抽屉正文是用户
      // 期望「删除会话即消失」的敏感数据，不能留到登出或整页刷新才清。
      trace.clearTraceRecords(sid)
    },
    reconcileSideTaskPendingCounts: sideTask.reconcileSideTaskPendingCounts,
    clearSideTaskUnread: sideTask.clearSideTaskUnread,
    setCompacting: (sid, v) => messageRuntime.setCompacting(sid, v),
    clearLlmRetry: (sid) => messageRuntime.clearLlmRetry(sid),
    setLlmRetry: (sid, info) => messageRuntime.setLlmRetry(sid, info),
    setExecutionError: (sid, msg) => messageRuntime.setExecutionError(sid, msg),
    isChildSession: (sid) => subagent.isSubagentSession(sid) || sideTask.findSideTaskRootKey(Number(sid)) != null,
  })

  const messageRuntime = createMessageRuntimeModule({
    getActiveSessionId: () => list.activeSessionId.value,
    syncSideTaskPendingCount: sideTask.syncSideTaskPendingCount,
    syncSessionPendingCount: list.syncSessionPendingCount,
  })

  /** 左侧任务列表过滤（关键词 → 命中会话）：命中结果里本地没有的会话补进过滤旁路表。 */
  const listFilter = createSessionListFilterModule({
    ensureFilterEntities: list.ensureFilterEntities,
  })

  function reset() {
    list.reset()
    listFilter.clear()
    messageRuntime.reset()
    sideTask.reset()
    subagent.reset()
    trace.reset()
    viewingSideTaskId.value = null
  }

  return {
    // list domain
    ...list,
    // list filter domain（关键词 / 结果独立于各列表投影）
    listFilterKeyword: listFilter.keyword,
    listFilterStatus: listFilter.status,
    listFilterIds: listFilter.ids,
    listFilterMatches: listFilter.matches,
    listFilterPartial: listFilter.partial,
    listFilterScannedSessions: listFilter.scannedSessions,
    listFilterActive: listFilter.active,
    setListFilterKeyword: listFilter.setKeyword,
    runListFilterNow: listFilter.runNow,
    clearListFilter: listFilter.clear,
    // message runtime domain
    ...messageRuntime,
    // sideTask domain
    ...sideTask,
    // subagent domain
    ...subagent,
    // run trace domain
    ...trace,
    // shared
    viewingSideTaskId,
    setViewingSideTask,
    reset,
  }
})
