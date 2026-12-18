import type {
  SignalCompareMode,
  SignalProbeType,
  SignalWatcherStatus,
  SignalWatcherView,
  SessionScheduledTaskView,
} from '../api'

export type PillTone = 'green' | 'amber' | 'red' | 'muted' | 'primary'

export type WatcherSessionRelation = 'specified' | 'reuse' | 'triggered'

export const WATCHER_RELATION_LABELS: Record<WatcherSessionRelation, string> = {
  specified: '指定会话',
  reuse: '复用会话',
  triggered: '触发本会话',
}

export const WATCHER_STATUS_LABELS: Record<SignalWatcherStatus, string> = {
  ACTIVE: '运行中',
  PAUSED: '已暂停',
  DISABLED: '已停用',
}

export const WATCHER_COMPARE_LABELS: Record<SignalCompareMode, string> = {
  HASH: '内容哈希',
  JSON_FIELD: 'JSON 字段',
  STATUS_CODE: '状态码',
}

export const WATCHER_PROBE_LABELS: Record<SignalProbeType, string> = {
  HTTP: 'HTTP',
  SCRIPT: '脚本',
}

/** 判定哨兵与当前会话的关联方式。 */
export function resolveWatcherSessionRelation(
  watcher: Pick<SignalWatcherView, 'triggerMode' | 'specifiedSessionId' | 'reuseSessionId'>,
  sessionId: number | null,
): WatcherSessionRelation {
  if (sessionId != null) {
    if (watcher.triggerMode === 'SPECIFIED_SESSION' && Number(watcher.specifiedSessionId) === sessionId) {
      return 'specified'
    }
    if (watcher.triggerMode === 'REUSE_SESSION' && Number(watcher.reuseSessionId) === sessionId) {
      return 'reuse'
    }
  }
  return 'triggered'
}

/** 判断定时任务是否已完结（后端以 1/0 存储）。 */
export function isScheduledTaskFinished(task: Pick<SessionScheduledTaskView, 'finished'>): boolean {
  return Number(task.finished) === 1
}

/** 排除已完结的定时任务（右侧检查器只关注仍生效或暂停中的任务）。 */
export function filterUnfinishedScheduledTasks<T extends Pick<SessionScheduledTaskView, 'finished'>>(
  tasks: readonly T[],
): T[] {
  return tasks.filter((t) => !isScheduledTaskFinished(t))
}

/** 定时任务排序：启用中 > 已暂停 > 已完结；同档按最近下次触发时间升序 / id 降序。 */
export function sortSessionScheduledTasks<T extends Pick<SessionScheduledTaskView, 'id' | 'finished' | 'status' | 'nextFireTime'>>(
  tasks: readonly T[],
): T[] {
  const rank = (t: T): number => {
    if (Number(t.finished) === 1) return 2
    return t.status === 'ACTIVE' ? 0 : 1
  }
  return [...tasks].sort((a, b) => {
    const r = rank(a) - rank(b)
    if (r !== 0) return r
    if (a.nextFireTime && b.nextFireTime) {
      const cmp = a.nextFireTime.localeCompare(b.nextFireTime)
      if (cmp !== 0) return cmp
    } else if (a.nextFireTime) {
      return -1
    } else if (b.nextFireTime) {
      return 1
    }
    return b.id - a.id
  })
}

export interface ScheduledTasksSummary {
  total: number
  active: number
  paused: number
  finished: number
  pillText: string
  pillTone: PillTone
}

export function summarizeScheduledTasks(
  tasks: readonly Pick<SessionScheduledTaskView, 'finished' | 'status'>[],
): ScheduledTasksSummary {
  let active = 0
  let paused = 0
  let finished = 0
  for (const t of tasks) {
    if (Number(t.finished) === 1) finished++
    else if (t.status === 'ACTIVE') active++
    else paused++
  }
  const total = tasks.length
  if (total === 0) {
    return { total: 0, active: 0, paused: 0, finished: 0, pillText: '', pillTone: 'muted' }
  }
  if (active > 0) {
    return {
      total,
      active,
      paused,
      finished,
      pillText: paused > 0 ? `${active}/${total} 启用` : `${active} 启用`,
      pillTone: 'green',
    }
  }
  if (paused > 0) {
    return { total, active, paused, finished, pillText: `${paused} 暂停`, pillTone: 'amber' }
  }
  return { total, active, paused, finished, pillText: `${finished} 完结`, pillTone: 'muted' }
}

/** 信号哨兵排序：已停用（需处理）与运行中靠前，已暂停靠后；同档按 id 降序。 */
export function sortSessionSignalWatchers<T extends Pick<SignalWatcherView, 'id' | 'status'>>(
  watchers: readonly T[],
): T[] {
  const rank = (status: SignalWatcherStatus): number => {
    if (status === 'DISABLED') return 0
    if (status === 'ACTIVE') return 1
    return 2
  }
  return [...watchers].sort((a, b) => {
    const r = rank(a.status) - rank(b.status)
    if (r !== 0) return r
    return b.id - a.id
  })
}

export interface SignalWatchersSummary {
  total: number
  active: number
  paused: number
  disabled: number
  pillText: string
  pillTone: PillTone
}

export function summarizeSignalWatchers(
  watchers: readonly Pick<SignalWatcherView, 'status'>[],
): SignalWatchersSummary {
  let active = 0
  let paused = 0
  let disabled = 0
  for (const w of watchers) {
    if (w.status === 'ACTIVE') active++
    else if (w.status === 'DISABLED') disabled++
    else paused++
  }
  const total = watchers.length
  if (total === 0) {
    return { total: 0, active: 0, paused: 0, disabled: 0, pillText: '', pillTone: 'muted' }
  }
  if (disabled > 0) {
    return {
      total,
      active,
      paused,
      disabled,
      pillText: active > 0 ? `${active} 监控 · ${disabled} 停用` : `${disabled} 停用`,
      pillTone: 'red',
    }
  }
  if (active > 0) {
    return {
      total,
      active,
      paused,
      disabled,
      pillText: paused > 0 ? `${active}/${total} 监控` : `${active} 监控`,
      pillTone: 'green',
    }
  }
  return { total, active, paused, disabled, pillText: `${paused} 暂停`, pillTone: 'amber' }
}

/** 紧凑时间格式化：MM/DD HH:mm。 */
export function formatCompactDateTime(value: string | null | undefined): string {
  if (!value) return '—'
  const normalized = value.includes('T') ? value : value.replace(' ', 'T')
  const d = new Date(normalized)
  if (Number.isNaN(d.getTime())) {
    return value.replace('T', ' ').slice(5, 16)
  }
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 紧凑轮询间隔文案：15m / 1h / 2h30m / 1d。 */
export function formatIntervalCompact(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return '—'
  if (minutes < 60) return `每 ${minutes} 分钟`
  if (minutes % 1440 === 0) return `每 ${minutes / 1440} 天`
  if (minutes % 60 === 0) return `每 ${minutes / 60} 小时`
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return `每 ${h} 时 ${m} 分`
}
