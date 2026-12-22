import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AxiosAdapter } from 'axios'
import { ElMessage } from 'element-plus'
import { api, listScheduledTaskSessionOptions, searchSessions } from './index'

vi.mock('element-plus', () => ({ ElMessage: { error: vi.fn() } }))
vi.mock('../stores/auth', () => ({ useAuthStore: vi.fn() }))
vi.mock('../utils/auth-storage', () => ({
  getToken: vi.fn(() => null),
  getRefreshToken: vi.fn(),
  setTokens: vi.fn(),
}))
vi.mock('../utils/login-redirect', () => ({ redirectToLogin: vi.fn() }))

const originalAdapter = api.defaults.adapter

function businessErrorAdapter(code: number, message: string): AxiosAdapter {
  return async (config) => ({
    data: { code, message, data: null },
    status: 200,
    statusText: 'OK',
    headers: {},
    config,
  })
}

afterEach(() => {
  api.defaults.adapter = originalAdapter
  vi.clearAllMocks()
})

describe('API business error toast suppression', () => {
  it('does not toast SEARCH_BUSY for session search', async () => {
    api.defaults.adapter = businessErrorAdapter(3062, '搜索繁忙，请稍后重试')

    await expect(searchSessions('bigda', {
      dateFrom: '2026-11-25',
      dateTo: '2026-12-01',
    })).rejects.toMatchObject({ code: 3062 })

    expect(ElMessage.error).not.toHaveBeenCalled()
  })

  it('still toasts ordinary business errors', async () => {
    api.defaults.adapter = businessErrorAdapter(1001, '参数不合法')

    await expect(api.get('/test')).rejects.toMatchObject({ code: 1001 })

    expect(ElMessage.error).toHaveBeenCalledWith('参数不合法')
  })
})

describe('listScheduledTaskSessionOptions', () => {
  it('过滤非主会话与无 agentId 项，标题兜底未命名会话，空关键词不带 params', async () => {
    const captured: { config: Parameters<AxiosAdapter>[0] | null } = { config: null }
    api.defaults.adapter = async (config) => {
      captured.config = config
      return {
        data: {
          code: 0,
          message: 'success',
          data: [
            { id: 1, title: ' 日报 ', sessionType: 'NORMAL', agentId: 9, agentName: '助手A', executionMode: 'CLOUD' },
            { id: 2, title: '', sessionType: 'NORMAL', agentId: 10, agentName: null, executionMode: 'LOCAL' },
            { id: 3, title: '边路任务', sessionType: 'SIDE_TASK', agentId: 9, agentName: '助手A', executionMode: 'CLOUD' },
            { id: 4, title: '无 Agent', sessionType: 'NORMAL', agentId: null, agentName: null, executionMode: 'CLOUD' },
          ],
        },
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      }
    }

    const list = await listScheduledTaskSessionOptions('   ')

    expect(list).toEqual([
      { id: 1, title: '日报', agentId: 9, agentName: '助手A', executionMode: 'CLOUD' },
      { id: 2, title: '未命名会话', agentId: 10, agentName: null, executionMode: 'LOCAL' },
    ])
    expect(captured.config?.params).toBeUndefined()
  })

  it('关键词去除首尾空格后传给服务端', async () => {
    let capturedParams: unknown
    api.defaults.adapter = async (config) => {
      capturedParams = config.params
      return {
        data: {
          code: 0,
          message: 'success',
          data: [
            { id: 5, title: '发布会', sessionType: 'NORMAL', agentId: 9, agentName: '助手A', executionMode: 'CLOUD' },
          ],
        },
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      }
    }

    const list = await listScheduledTaskSessionOptions('  日报  ')

    expect(list).toEqual([
      { id: 5, title: '发布会', agentId: 9, agentName: '助手A', executionMode: 'CLOUD' },
    ])
    expect(capturedParams).toEqual({ keyword: '日报' })
  })
})
