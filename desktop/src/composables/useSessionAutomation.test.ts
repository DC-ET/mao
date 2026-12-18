import { nextTick, ref } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionScheduledTaskView, SignalWatcherView } from '../api'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (v: T) => void
  reject: (e: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const schedCalls: Array<number | undefined> = []
const watcherCalls: Array<number | undefined> = []
const schedDeferreds = new Map<number, Deferred<SessionScheduledTaskView[]>>()
const watcherDeferreds = new Map<number, Deferred<SignalWatcherView[]>>()

vi.mock('../api', () => ({
  listScheduledTasks: (params?: { sessionId?: number }) => {
    schedCalls.push(params?.sessionId)
    const d = deferred<SessionScheduledTaskView[]>()
    if (params?.sessionId != null) schedDeferreds.set(params.sessionId, d)
    return d.promise
  },
  listSignalWatchers: (params?: { sessionId?: number }) => {
    watcherCalls.push(params?.sessionId)
    const d = deferred<SignalWatcherView[]>()
    if (params?.sessionId != null) watcherDeferreds.set(params.sessionId, d)
    return d.promise
  },
}))

import { useSessionAutomation } from './useSessionAutomation'

async function flush(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
    await nextTick()
  }
}

beforeEach(() => {
  schedCalls.length = 0
  watcherCalls.length = 0
  schedDeferreds.clear()
  watcherDeferreds.clear()
})

describe('useSessionAutomation 会话自动化加载与竞态保护', () => {
  it('切换会话时丢弃旧会话迟到响应，仅保留新会话数据', async () => {
    const sid = ref<number | null>(11)
    const enabled = ref(true)
    const state = useSessionAutomation(sid, enabled)

    expect(schedCalls).toEqual([11])
    expect(watcherCalls).toEqual([11])

    sid.value = 22
    await flush()
    expect(schedCalls).toEqual([11, 22])
    expect(watcherCalls).toEqual([11, 22])

    // 旧会话 11 的迟到响应必须被忽略
    schedDeferreds.get(11)!.resolve([{ id: 1, sessionId: 11, name: '旧任务' } as SessionScheduledTaskView])
    watcherDeferreds.get(11)!.resolve([{ id: 101, name: '旧哨兵' } as SignalWatcherView])
    await flush()

    expect(state.scheduledTasks.value).toEqual([])
    expect(state.signalWatchers.value).toEqual([])

    // 新会话 22 正常落盘
    schedDeferreds.get(22)!.resolve([{ id: 2, sessionId: 22, name: '新任务' } as SessionScheduledTaskView])
    watcherDeferreds.get(22)!.resolve([{ id: 102, name: '新哨兵' } as SignalWatcherView])
    await flush()

    expect(state.scheduledTasks.value.map((t) => t.name)).toEqual(['新任务'])
    expect(state.signalWatchers.value.map((w) => w.name)).toEqual(['新哨兵'])
  })

  it('单侧失败不影响另一侧正常展示', async () => {
    const sid = ref<number | null>(33)
    const enabled = ref(true)
    const state = useSessionAutomation(sid, enabled)

    schedDeferreds.get(33)!.reject(new Error('network'))
    watcherDeferreds.get(33)!.resolve([{ id: 201, name: '哨兵A' } as SignalWatcherView])
    await flush()

    expect(state.scheduledError.value).toBe(true)
    expect(state.watchersError.value).toBe(false)
    expect(state.signalWatchers.value.map((w) => w.name)).toEqual(['哨兵A'])
  })

  it('未启用或无 sessionId 时不发请求并清空数据', async () => {
    const sid = ref<number | null>(null)
    const enabled = ref(false)
    const state = useSessionAutomation(sid, enabled)
    await flush()

    expect(schedCalls).toEqual([])
    expect(watcherCalls).toEqual([])
    expect(state.scheduledTasks.value).toEqual([])
    expect(state.signalWatchers.value).toEqual([])
  })

  it('排除已完结（finished=1）的定时任务，更新为完结时立即移除', async () => {
    const sid = ref<number | null>(44)
    const enabled = ref(true)
    const state = useSessionAutomation(sid, enabled)

    schedDeferreds.get(44)!.resolve([
      { id: 1, sessionId: 44, name: '一次性已完结', status: 'ACTIVE', finished: 1 } as SessionScheduledTaskView,
      { id: 2, sessionId: 44, name: '周期启用中', status: 'ACTIVE', finished: 0 } as SessionScheduledTaskView,
      { id: 3, sessionId: 44, name: '暂停中', status: 'PAUSED', finished: 0 } as SessionScheduledTaskView,
    ])
    watcherDeferreds.get(44)!.resolve([])
    await flush()

    expect(state.scheduledTasks.value.map((t) => t.id)).toEqual([2, 3])

    state.applyScheduledTaskUpdate({
      id: 2,
      sessionId: 44,
      name: '周期启用中',
      status: 'ACTIVE',
      finished: 1,
    } as SessionScheduledTaskView)
    expect(state.scheduledTasks.value.map((t) => t.id)).toEqual([3])
  })
})
