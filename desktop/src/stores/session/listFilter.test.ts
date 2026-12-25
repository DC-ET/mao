import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'

const { filterSessionsMock } = vi.hoisted(() => ({ filterSessionsMock: vi.fn() }))
vi.mock('../../api', () => ({ filterSessions: (...args: unknown[]) => filterSessionsMock(...args) }))

import { createSessionListFilterModule, LIST_FILTER_DEBOUNCE_MS } from './listFilter'

function setup() {
  const ensureFilterEntities = vi.fn()
  const mod = createSessionListFilterModule({ ensureFilterEntities })
  return { mod, ensureFilterEntities }
}

const scopeAll = { groupKey: null }
const scopeWorkspace = { groupKey: 'LOCAL:/tmp/ws' }
const scopeArchived = { groupKey: null, status: 'ARCHIVED' as const }

function result(ids: number[], extra: Record<string, unknown> = {}) {
  return {
    items: ids.map((id) => ({ id, title: `t${id}` })),
    matches: Object.fromEntries(ids.map((id) => [String(id), { titleHit: true }])),
    partial: false,
    scannedSessions: ids.length,
    ...extra,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** 走完防抖 + 请求落地的微任务 */
const runDebounced = async () => {
  await vi.advanceTimersByTimeAsync(LIST_FILTER_DEBOUNCE_MS + 1)
}

beforeEach(() => {
  vi.useFakeTimers()
  filterSessionsMock.mockReset()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('createSessionListFilterModule', () => {
  it('空关键词不下发；输入后 300ms 防抖，连续输入只在停顿后发最后一次', async () => {
    const { mod } = setup()
    mod.setKeyword('   ', scopeAll)
    await runDebounced()
    expect(filterSessionsMock).not.toHaveBeenCalled()
    expect(mod.active.value).toBe(false)

    filterSessionsMock.mockResolvedValue(result([1]))
    mod.setKeyword('登', scopeAll)
    vi.advanceTimersByTime(100)
    mod.setKeyword('登录', scopeAll)
    vi.advanceTimersByTime(100)
    mod.setKeyword('登录失', scopeAll)
    expect(filterSessionsMock).not.toHaveBeenCalled()
    await runDebounced()
    expect(filterSessionsMock).toHaveBeenCalledTimes(1)
    expect(filterSessionsMock.mock.calls[0]![0]).toBe('登录失')
  })

  it('按传入范围请求：工作区内带 groupKey，全部工作区不带', async () => {
    const { mod } = setup()
    filterSessionsMock.mockResolvedValue(result([1]))
    mod.setKeyword('登录', scopeWorkspace)
    await runDebounced()
    expect(filterSessionsMock.mock.calls[0]![1]).toMatchObject({ groupKey: 'LOCAL:/tmp/ws' })

    mod.setKeyword('登录', scopeAll)
    await runDebounced()
    expect(filterSessionsMock.mock.calls[1]![1]).toMatchObject({ groupKey: null })

    mod.setKeyword('登录', scopeArchived)
    await runDebounced()
    expect(filterSessionsMock.mock.calls[2]![1]).toMatchObject({ groupKey: null, status: 'ARCHIVED' })
  })

  it('结果：ids 保持服务端顺序且只留有匹配信息的会话；snippet 缺省为 null；命中会话交给实体表补齐', async () => {
    const { mod, ensureFilterEntities } = setup()
    filterSessionsMock.mockResolvedValue({
      items: [{ id: 3, title: 'c' }, { id: 1, title: 'a' }, { id: 2, title: 'b' }],
      matches: {
        3: { titleHit: true },
        // 仅标题命中时服务端省略 snippet（Jackson 口径）
        1: { titleHit: false, snippet: '登录一直失败' },
      },
      partial: true,
      scannedSessions: 42,
    })
    mod.setKeyword('登录', scopeAll)
    await runDebounced()
    expect(mod.status.value).toBe('results')
    expect(mod.ids.value).toEqual(['3', '1'])
    expect(mod.matches.value.get('3')).toEqual({ titleHit: true, snippet: null })
    expect(mod.matches.value.get('1')).toEqual({ titleHit: false, snippet: '登录一直失败' })
    expect(mod.matches.value.has('2')).toBe(false)
    expect(mod.partial.value).toBe(true)
    expect(mod.scannedSessions.value).toBe(42)
    expect(ensureFilterEntities).toHaveBeenCalledWith([
      { id: 3, title: 'c' }, { id: 1, title: 'a' }, { id: 2, title: 'b' },
    ])
  })

  it('没有命中 → empty', async () => {
    const { mod } = setup()
    filterSessionsMock.mockResolvedValue(result([]))
    mod.setKeyword('不存在', scopeAll)
    await runDebounced()
    expect(mod.status.value).toBe('empty')
    expect(mod.ids.value).toEqual([])
  })

  it('竞态：新关键词先返回、旧响应后到，旧响应整条丢弃', async () => {
    const { mod, ensureFilterEntities } = setup()
    const slow = deferred<ReturnType<typeof result>>()
    const fast = deferred<ReturnType<typeof result>>()
    filterSessionsMock.mockReturnValueOnce(slow.promise).mockReturnValueOnce(fast.promise)

    mod.setKeyword('旧', scopeAll)
    await runDebounced()
    expect(mod.status.value).toBe('loading')
    mod.setKeyword('新', scopeAll)
    await runDebounced()
    fast.resolve(result([2]))
    await vi.advanceTimersByTimeAsync(0)
    expect(mod.ids.value).toEqual(['2'])
    expect(mod.status.value).toBe('results')

    slow.resolve(result([1]))
    await vi.advanceTimersByTimeAsync(0)
    expect(mod.ids.value).toEqual(['2'])
    expect(ensureFilterEntities).toHaveBeenCalledTimes(1)
  })

  it('清空关键词：在途请求被取消、回到 idle，晚到的响应不落地', async () => {
    const { mod, ensureFilterEntities } = setup()
    const pending = deferred<ReturnType<typeof result>>()
    filterSessionsMock.mockReturnValueOnce(pending.promise)
    mod.setKeyword('登录', scopeAll)
    await runDebounced()
    const signal = filterSessionsMock.mock.calls[0]![1].signal as AbortSignal
    expect(signal.aborted).toBe(false)

    mod.clear()
    expect(mod.keyword.value).toBe('')
    expect(mod.active.value).toBe(false)
    expect(mod.status.value).toBe('idle')
    expect(signal.aborted).toBe(true)

    pending.resolve(result([1]))
    await vi.advanceTimersByTimeAsync(0)
    expect(mod.ids.value).toEqual([])
    expect(mod.status.value).toBe('idle')
    expect(ensureFilterEntities).not.toHaveBeenCalled()
  })

  it('请求失败记为 error；被新一轮取消的请求不算失败', async () => {
    const { mod } = setup()
    const cancelled = deferred<ReturnType<typeof result>>()
    filterSessionsMock.mockReturnValueOnce(cancelled.promise).mockResolvedValueOnce(result([5]))
    mod.setKeyword('登录', scopeAll)
    await runDebounced()
    mod.runNow(scopeAll)
    cancelled.reject(new Error('canceled'))
    await vi.advanceTimersByTimeAsync(0)
    expect(mod.status.value).toBe('results')
    expect(mod.ids.value).toEqual(['5'])

    filterSessionsMock.mockRejectedValueOnce(new Error('network'))
    mod.runNow(scopeAll)
    await vi.advanceTimersByTimeAsync(0)
    expect(mod.status.value).toBe('error')
  })

  it('runNow 跳过防抖并取消尚未触发的请求；reset 只清结果不动关键词', async () => {
    const { mod } = setup()
    filterSessionsMock.mockResolvedValue(result([1]))
    mod.setKeyword('登录', scopeAll)
    mod.runNow(scopeAll)
    await vi.advanceTimersByTimeAsync(0)
    expect(filterSessionsMock).toHaveBeenCalledTimes(1)
    // 防抖定时器已被取消：到点不会再发第二次
    await runDebounced()
    expect(filterSessionsMock).toHaveBeenCalledTimes(1)

    mod.reset()
    expect(mod.keyword.value).toBe('登录')
    expect(mod.status.value).toBe('idle')
    expect(mod.ids.value).toEqual([])
  })
})
