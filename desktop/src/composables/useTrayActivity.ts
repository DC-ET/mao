import { watch } from 'vue'
import { ACTIVE_PHASES, useSessionStore, type TaskPhase } from '../stores/session'

type Phased = {
  id?: string | number
  phase?: TaskPhase | null
  unread?: boolean
  status?: string
  sessionType?: string
  title?: string
  updatedAt?: string
}

const RECENT_SESSION_LIMIT = 10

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

function isCompletedUnread(item: Phased, activeId: string | null): boolean {
  if (!item.unread || item.phase !== 'COMPLETED') return false
  if (item.status === 'ARCHIVED' || item.sessionType === 'SUBAGENT') return false
  if (item.id == null) return false
  if (activeId && String(item.id) === activeId) return false
  return true
}

/** 已完成且用户还没打开过的任务数。正在看的会话不算。 */
export function completedUnreadCount(state: {
  sessionEntities: Iterable<[string, Phased]>
  sideTaskCache: Iterable<[string, Phased[]]>
  activeSessionId?: string | null
}): number {
  const activeId = state.activeSessionId ? String(state.activeSessionId) : null
  const ids = new Set<string>()
  for (const [id, session] of state.sessionEntities) {
    if (isCompletedUnread({ ...session, id: session.id ?? id }, activeId)) ids.add(String(session.id ?? id))
  }
  for (const [, list] of state.sideTaskCache) {
    for (const item of list) {
      if (isCompletedUnread(item, activeId)) ids.add(String(item.id))
    }
  }
  return ids.size
}

/** 菜单里的最近主会话，按更新时间从新到旧，最多 10 条。 */
export function recentTraySessions(
  sessionEntities: Iterable<[string, Phased]>,
  limit = RECENT_SESSION_LIMIT,
): Array<{ id: string; title: string }> {
  const list: Array<{ id: string; title: string; updatedAt: string }> = []
  for (const [id, session] of sessionEntities) {
    if (session.status === 'ARCHIVED') continue
    if (session.sessionType === 'SUBAGENT' || session.sessionType === 'SIDE_TASK') continue
    const sid = String(session.id ?? id)
    if (!sid) continue
    const title = (session.title || '').replace(/\s+/g, ' ').trim() || '未命名会话'
    list.push({ id: sid, title, updatedAt: session.updatedAt || '' })
  }
  list.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
  return list.slice(0, limit).map(({ id, title }) => ({ id, title }))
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
    () => ({
      active: anySessionRunning({
        sessionEntities: store.sessionEntities,
        sideTaskCache: store.sideTaskCache,
        subagentCache: store.subagentCache,
      }),
      unreadCount: completedUnreadCount({
        sessionEntities: store.sessionEntities,
        sideTaskCache: store.sideTaskCache,
        activeSessionId: store.activeSessionId,
      }),
      sessions: recentTraySessions(store.sessionEntities),
    }),
    (state) => {
      void api.desktopTrayActivity(state.active)
      if (typeof api.desktopTrayMenu === 'function') {
        void api.desktopTrayMenu({ unreadCount: state.unreadCount, sessions: state.sessions })
      }
    },
    { immediate: true },
  )
}

export function resetTrayActivityForTest(): void {
  started = false
}
