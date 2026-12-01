import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AxiosAdapter } from 'axios'
import { ElMessage } from 'element-plus'
import { api, searchSessions } from './index'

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
