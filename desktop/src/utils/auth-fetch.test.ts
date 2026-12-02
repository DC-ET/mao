// 鉴权 fetch（2026-12-02 下载 401 修复）：access token 过期时刷新并重试一次。
// 回归背景：页面挂着超过 token 有效期后点下载，裸 fetch 不触发 axios 拦截器的续期，
// 连续 401「未登录或登录已过期」；刷新页面（/users/me 401 → /auth/refresh）后再点就成功。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  token: 'old-token' as string | null,
  refresh: vi.fn(),
}))

vi.mock('./auth-storage', () => ({ getToken: () => state.token }))
vi.mock('./token-refresh', () => ({ refreshAccessToken: () => state.refresh() }))

import { authFetch } from './auth-fetch'

function callOf(mock: ReturnType<typeof vi.fn>, index: number): [string, RequestInit] {
  return mock.mock.calls[index] as unknown as [string, RequestInit]
}

function headersOf(init: RequestInit): Record<string, string> {
  return init.headers as Record<string, string>
}

beforeEach(() => {
  state.token = 'old-token'
  state.refresh.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('authFetch', () => {
  it('正常请求：附 Bearer，并把 URL 里渲染期拼的旧 token 换成当前 token', async () => {
    const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const resp = await authFetch('/api/v1/files/send-download?id=x&token=stale')

    expect(resp.status).toBe(200)
    const [url, init] = callOf(fetchMock, 0)
    expect(url).toBe('/api/v1/files/send-download?id=x&token=old-token')
    expect(headersOf(init).Authorization).toBe('Bearer old-token')
  })

  it('401 时刷新 access token 后重试一次，重试同时替换 URL token 与请求头', async () => {
    let calls = 0
    const fetchMock = vi.fn(async () => {
      calls += 1
      return calls === 1 ? new Response('', { status: 401 }) : new Response('bytes', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    state.refresh.mockResolvedValue('new-token')

    const resp = await authFetch('/api/v1/files/send-download?id=x&token=stale')

    expect(resp.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [url, init] = callOf(fetchMock, 1)
    expect(url).toBe('/api/v1/files/send-download?id=x&token=new-token')
    expect(headersOf(init).Authorization).toBe('Bearer new-token')
  })

  it('刷新失败时保留原 401 响应，交给调用方展示错误（不重复跳登录页）', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 401 }))
    vi.stubGlobal('fetch', fetchMock)
    state.refresh.mockRejectedValue(new Error('No refresh token'))

    const resp = await authFetch('/api/v1/files/send-download-ticket', { method: 'POST' })

    expect(resp.status).toBe(401)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('非 401 失败（如 404）不触发刷新', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 404 }))
    vi.stubGlobal('fetch', fetchMock)

    const resp = await authFetch('/api/v1/files/send-download?id=x')

    expect(resp.status).toBe(404)
    expect(state.refresh).not.toHaveBeenCalled()
  })

  it('无 token 时不附加 Authorization，URL 原样保留', async () => {
    state.token = null
    const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await authFetch('/api/v1/files/send-download?id=x&token=stale')

    const [url, init] = callOf(fetchMock, 0)
    expect(url).toBe('/api/v1/files/send-download?id=x&token=stale')
    expect(init.headers).toBeUndefined()
  })
})
