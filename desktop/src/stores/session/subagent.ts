import { ref } from 'vue'
import type { TaskPhase, SubagentItem } from './types'

/** 子代理（Subagent）缓存与操作：按父会话分组的列表、delegate 绑定。 */
export function createSubagentModule(ctx?: {
  /** 实时相位水位（WS 事件登记），用于防止迟到的 REST 列表快照把已终态的子代理打回 RUNNING。 */
  getLivePhase?: (sessionId: string) => TaskPhase | undefined
}) {
  // Subagent list cache keyed by parentSessionId
  const subagentCache = ref<Map<string, SubagentItem[]>>(new Map())
  /** parent tool_call_id → child session id（并行 delegate 精确绑定） */
  const delegateToolCallBindings = ref<Map<string, number>>(new Map())

  function setSubagents(parentSessionId: string, tasks: SubagentItem[]) {
    const getLivePhase = ctx?.getLivePhase
    const merged = getLivePhase
      ? tasks.map((task) => {
          const livePhase = getLivePhase(String(task.id))
          if (!livePhase || livePhase === task.phase) return task
          return { ...task, phase: livePhase }
        })
      : tasks
    subagentCache.value.set(String(parentSessionId), merged)
    subagentCache.value = new Map(subagentCache.value)
  }

  function addSubagent(parentSessionId: string, task: SubagentItem) {
    const key = String(parentSessionId)
    const list = subagentCache.value.get(key) ?? []
    const filtered = list.filter(t => t.id !== task.id)
    subagentCache.value.set(key, [task, ...filtered])
    subagentCache.value = new Map(subagentCache.value)
  }

  /**
   * 同一个子代理可能同时挂在两个父缓存桶下：创建事件按直接父会话入桶（边路任务触发的
   * 子代理落在边路任务 id 下），而主会话的 REST 子代理列表会递归带上边路任务下的子代理
   * （落在主会话 id 下）。所有副本必须一起更新——只更新命中的第一桶会留下一条永远
   * RUNNING 的副本，让菜单栏书写动画停不下来（托盘菜单又不展示子代理，界面上也看不到）。
   */
  function updateSubagentPhase(childSessionId: number, phase: TaskPhase) {
    let matched = false
    for (const [, list] of subagentCache.value) {
      for (const item of list) {
        if (item.id !== childSessionId) continue
        item.phase = phase
        matched = true
      }
    }
    if (matched) subagentCache.value = new Map(subagentCache.value)
  }

  /** 合并更新子代理元数据（补拉 /sessions/{id} 后写回缓存）。同样要覆盖全部父缓存桶。 */
  function updateSubagentMeta(childSessionId: number, meta: { title?: string; phase?: TaskPhase; modelId?: number }) {
    let matched = false
    for (const [, list] of subagentCache.value) {
      for (const item of list) {
        if (item.id !== childSessionId) continue
        if (meta.title) item.title = meta.title
        if (meta.phase) item.phase = meta.phase
        if (meta.modelId != null) item.modelId = meta.modelId
        matched = true
      }
    }
    if (matched) subagentCache.value = new Map(subagentCache.value)
  }

  function getSubagents(parentSessionId: string): SubagentItem[] {
    return subagentCache.value.get(String(parentSessionId)) ?? []
  }

  /** 是否已知的子代理会话：主会话视图（列表/托盘/未读角标）据此把子会话排除掉。 */
  function isSubagentSession(id: number | string | null | undefined): boolean {
    if (id == null) return false
    const sid = Number(id)
    if (!Number.isFinite(sid)) return false
    for (const [, list] of subagentCache.value) {
      if (list.some(t => t.id === sid)) return true
    }
    return false
  }

  function findSubagentChildId(
    parentSessionId: string,
    opts?: { runningOnly?: boolean; agentType?: string; task?: string }
  ): number | null {
    const list = getSubagents(parentSessionId)
    let candidates = opts?.runningOnly
      ? list.filter(t => t.phase === 'RUNNING' || t.phase === 'WAITING_APPROVAL' || t.phase === 'CANCELLING')
      : list
    if (opts?.agentType) {
      // agent_type 是类型判别：0 命中即「未绑定」，直接返回 null，
      // 不得回退到其它类型的候选（否则 delegate 卡片会绑到别的子代理会话）。
      // 下方 task 过滤的有意放宽保持不变（任务文案可能不一致）。
      const byType = candidates.filter(t => t.agentType === opts.agentType)
      if (byType.length === 0) return null
      candidates = byType
    }
    if (opts?.task != null && opts.task !== '') {
      const byTask = candidates.filter(t => t.taskDescription === opts.task)
      if (byTask.length === 1) return byTask[0].id
      if (byTask.length > 1) candidates = byTask
    }
    return candidates.length === 1 ? candidates[0].id : null
  }

  function bindDelegateToolCall(toolCallId: string, childSessionId: number) {
    if (!toolCallId || !(childSessionId > 0)) return
    delegateToolCallBindings.value.set(String(toolCallId), childSessionId)
    delegateToolCallBindings.value = new Map(delegateToolCallBindings.value)
  }

  function findSubagentByToolCallId(toolCallId: string | undefined | null): number | null {
    if (!toolCallId) return null
    const id = delegateToolCallBindings.value.get(String(toolCallId))
    return id != null && id > 0 ? id : null
  }

  function reset() {
    subagentCache.value = new Map()
    delegateToolCallBindings.value = new Map()
  }

  return {
    subagentCache,
    delegateToolCallBindings,
    setSubagents,
    addSubagent,
    updateSubagentPhase,
    updateSubagentMeta,
    getSubagents,
    isSubagentSession,
    findSubagentChildId,
    bindDelegateToolCall,
    findSubagentByToolCallId,
    reset,
  }
}
