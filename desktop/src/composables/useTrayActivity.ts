import { watch } from 'vue'
import { ACTIVE_PHASES, useSessionStore, type TaskPhase } from '../stores/session'

type Phased = { phase?: TaskPhase | null }

/** 主会话、边路任务、子代理里只要有一个还在跑，菜单栏就保持书写动画。 */
export function anySessionRunning(state: {
  sessionEntities: Iterable<[string, Phased]>
  sideTaskCache: Iterable<[string, Phased[]]>
  subagentCache: Iterable<[string, Phased[]]>
}): boolean {
  for (const [, session] of state.sessionEntities) {
    if (session.phase && ACTIVE_PHASES.has(session.phase)) return true
  }
  for (const [, list] of state.sideTaskCache) {
    if (list.some((item) => !!item.phase && ACTIVE_PHASES.has(item.phase))) return true
  }
  for (const [, list] of state.subagentCache) {
    if (list.some((item) => !!item.phase && ACTIVE_PHASES.has(item.phase))) return true
  }
  return false
}

let started = false

/** Electron 主进程托盘不感知会话相位。WS 连上后把「有没有任务在跑」推过去，幂等。 */
export function setupTrayActivity(): void {
  if (started || typeof window === 'undefined') return
  const api = window.electronAPI
  if (!api || typeof api.desktopTrayActivity !== 'function') return
  started = true
  const store = useSessionStore()
  watch(
    () => anySessionRunning({
      sessionEntities: store.sessionEntities,
      sideTaskCache: store.sideTaskCache,
      subagentCache: store.subagentCache,
    }),
    (active) => {
      void api.desktopTrayActivity(active)
    },
    { immediate: true },
  )
}

export function resetTrayActivityForTest(): void {
  started = false
}
