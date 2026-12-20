import { describe, expect, it, vi, beforeEach } from 'vitest'

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }))
vi.mock('../api', () => ({ fetchSessionSearchLimits: () => fetchMock() }))

import {
  DEFAULT_SESSION_SEARCH_LIMITS,
  getSessionSearchLimits,
  resetSessionSearchLimitsCache,
} from './sessionSearchLimits'

beforeEach(() => {
  resetSessionSearchLimitsCache()
  fetchMock.mockReset()
})

describe('getSessionSearchLimits', () => {
  it('取服务端阈值，60 秒内的再次取用走缓存', async () => {
    fetchMock.mockResolvedValue({ maxDays: 180, scanSessions: 800 })
    expect(await getSessionSearchLimits()).toEqual({ maxDays: 180, scanSessions: 800 })
    expect(await getSessionSearchLimits()).toEqual({ maxDays: 180, scanSessions: 800 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('并发取用共用一次在途请求', async () => {
    fetchMock.mockResolvedValue({ maxDays: 30, scanSessions: 100 })
    const [a, b] = await Promise.all([getSessionSearchLimits(), getSessionSearchLimits()])
    expect(a).toEqual(b)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('接口失败回落缺省值；非法值逐项回落', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network'))
    expect(await getSessionSearchLimits()).toEqual(DEFAULT_SESSION_SEARCH_LIMITS)

    resetSessionSearchLimitsCache()
    fetchMock.mockResolvedValueOnce({ maxDays: 0, scanSessions: 'x' })
    expect(await getSessionSearchLimits()).toEqual(DEFAULT_SESSION_SEARCH_LIMITS)

    resetSessionSearchLimitsCache()
    fetchMock.mockResolvedValueOnce(null)
    expect(await getSessionSearchLimits()).toEqual(DEFAULT_SESSION_SEARCH_LIMITS)
  })

  it('接口层同步抛错同样回落，不冒泡成未处理异常', async () => {
    fetchMock.mockImplementationOnce(() => { throw new Error('mock 缺导出') })
    await expect(getSessionSearchLimits()).resolves.toEqual(DEFAULT_SESSION_SEARCH_LIMITS)
  })
})
