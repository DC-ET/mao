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
  startedAt?: string
}

const RECENT_SESSION_LIMIT = 10
const RUNNING_SESSION_LIMIT = 10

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

export interface TrayMenuSession {
  id: string
  title: string
  unread: boolean
  /** 正在执行（ACTIVE_PHASES，含边路任务）：托盘菜单里单独成段，排在未读/最近之前 */
  running?: boolean
  parentSessionId?: string
}

function sessionTitle(title?: string): string {
  return (title || '').replace(/\s+/g, ' ').trim() || '未命名会话'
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
    list.push({ id: sid, title: sessionTitle(session.title), updatedAt: session.updatedAt || '' })
  }
  list.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
  return list.slice(0, limit).map(({ id, title }) => ({ id, title }))
}

/**
 * 正在执行的主会话与边路任务（与菜单栏书写动画同一套 ACTIVE_PHASES），按开始时间从早到晚。
 * 子代理不单独列：托盘菜单点开只能落到会话/边路 Tab，子代理在父会话的任务树里看。
 */
export function runningTraySessions(state: {
  sessionEntities: Iterable<[string, Phased]>
  sideTaskCache: Iterable<[string, Phased[]]>
}, limit = RUNNING_SESSION_LIMIT): TrayMenuSession[] {
  const list: Array<TrayMenuSession & { sortKey: string }> = []
  const seen = new Set<string>()
  const push = (item: Phased, parentSessionId?: string) => {
    if (!item.phase || !ACTIVE_PHASES.has(item.phase)) return
    if (item.status === 'ARCHIVED' || item.sessionType === 'SUBAGENT') return
    const id = item.id == null ? '' : String(item.id)
    if (!id || seen.has(id)) return
    seen.add(id)
    list.push({
      id,
      title: sessionTitle(item.title),
      unread: false,
      running: true,
      ...(parentSessionId ? { parentSessionId: String(parentSessionId) } : {}),
      sortKey: item.startedAt || item.updatedAt || '',
    })
  }
  for (const [id, session] of state.sessionEntities) {
    if (session.sessionType === 'SIDE_TASK') continue
    push({ ...session, id: session.id ?? id })
  }
  for (const [parentId, tasks] of state.sideTaskCache) {
    // 边路任务只可能在主会话下，父 id 由缓存 key 提供
    if (!parentId) continue
    for (const item of tasks) push(item, String(parentId))
  }
  list.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0))
  return list.slice(0, limit).map(({ sortKey: _sortKey, ...item }) => item)
}

/**
 * 托盘菜单：先「运行中」，再构成未读数的会话（含边路任务），最后其余最近主会话。
 * 未读项和羽毛旁的数字用同一套口径，点开才能对上「这 3 个是谁」。
 * 运行中的会话不再在下面重复出现。
 */
export function trayMenuSessions(state: {
  sessionEntities: Iterable<[string, Phased]>
  sideTaskCache: Iterable<[string, Phased[]]>
  activeSessionId?: string | null
}, limit = RECENT_SESSION_LIMIT): TrayMenuSession[] {
  const activeId = state.activeSessionId ? String(state.activeSessionId) : null
  const running = runningTraySessions(state)
  const runningIds = new Set(running.map((item) => item.id))
  const unread: Array<TrayMenuSession & { updatedAt: string }> = []
  const seen = new Set<string>(runningIds)
  const pushUnread = (item: Phased, parentSessionId?: string) => {
    if (!isCompletedUnread(item, activeId)) return
    const id = String(item.id)
    if (!id || seen.has(id)) return
    seen.add(id)
    unread.push({
      id,
      title: sessionTitle(item.title),
      unread: true,
      ...(parentSessionId ? { parentSessionId: String(parentSessionId) } : {}),
      updatedAt: item.updatedAt || '',
    })
  }
  for (const [id, session] of state.sessionEntities) {
    pushUnread({ ...session, id: session.id ?? id })
  }
  for (const [parentId, list] of state.sideTaskCache) {
    for (const item of list) pushUnread(item, String(parentId))
  }
  unread.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))

  const recent: Array<TrayMenuSession & { updatedAt: string }> = []
  for (const [id, session] of state.sessionEntities) {
    if (session.status === 'ARCHIVED') continue
    if (session.sessionType === 'SUBAGENT' || session.sessionType === 'SIDE_TASK') continue
    const sid = String(session.id ?? id)
    if (!sid || seen.has(sid)) continue
    recent.push({
      id: sid,
      title: sessionTitle(session.title),
      unread: false,
      updatedAt: session.updatedAt || '',
    })
  }
  recent.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
  const dropTime = ({ updatedAt: _updatedAt, ...item }: TrayMenuSession & { updatedAt: string }) => item
  return [
    ...running,
    ...unread.slice(0, limit).map(dropTime),
    ...recent.slice(0, limit).map(dropTime),
  ]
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
      sessions: trayMenuSessions({
        sessionEntities: store.sessionEntities,
        sideTaskCache: store.sideTaskCache,
        activeSessionId: store.activeSessionId,
      }),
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
