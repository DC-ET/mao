import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSkillSyncRunner, SKILL_SYNC_AUTH_EXPIRED_ERROR, type SkillSyncDonePayload, type SkillSyncIpcResult } from './skillSyncRunner'
import * as tokenRefresh from './token-refresh'
import * as tokenExpiry from './token-expiry'
import * as authStorage from './auth-storage'

vi.mock('./token-refresh', () => ({ refreshAccessToken: vi.fn() }))
vi.mock('./auth-storage', () => ({ getToken: vi.fn() }))
vi.mock('./token-expiry', () => ({ isTokenExpiring: vi.fn() }))
vi.mock('./api-base', () => ({ apiBaseUrl: () => 'http://localhost:9080/api/v1/' }))

const refreshAccessToken = vi.mocked(tokenRefresh.refreshAccessToken)
const getToken = vi.mocked(authStorage.getToken)
const isTokenExpiring = vi.mocked(tokenExpiry.isTokenExpiring)

function ipcSuccess(overrides: Partial<SkillSyncIpcResult> = {}): SkillSyncIpcResult {
  return { sessionId: 11, success: true, localSkillsDir: '~/.mao/runtime/host/11/skills', ...overrides }
}

describe('skillSyncRunner', () => {
  let reports: SkillSyncDonePayload[]
  let skillSync: ReturnType<typeof vi.fn>
  let runner: ReturnType<typeof createSkillSyncRunner>

  beforeEach(() => {
    vi.clearAllMocks()
    reports = []
    skillSync = vi.fn()
    runner = createSkillSyncRunner({
      skillSync: skillSync as unknown as (sessionId: number, syncUrl: string, token: string, workspace: string, apiBase: string) => Promise<SkillSyncIpcResult | undefined>,
      report: (payload) => reports.push(payload),
    })
  })

  afterEach(() => {
    runner.clear()
  })

  it('换票预检：token 过期先 refresh，用新 token 下载并回报 done', async () => {
    getToken.mockReturnValue('expired-token')
    isTokenExpiring.mockReturnValue(true)
    refreshAccessToken.mockResolvedValue('fresh-token')
    skillSync.mockResolvedValue(ipcSuccess())

    await runner.run({ sessionId: 11, syncUrl: '/v1/skills/sync-package?sessionId=11', workspace: '', syncId: 's-1', receivedAt: Date.now() })

    expect(refreshAccessToken).toHaveBeenCalledTimes(1)
    expect(skillSync).toHaveBeenCalledWith(11, '/v1/skills/sync-package?sessionId=11', 'fresh-token', '', 'http://localhost:9080/api')
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ sessionId: 11, success: true, syncId: 's-1' })
    expect(reports[0].durationMs).toBeGreaterThanOrEqual(0)
  })

  it('换票失败不放弃：仍用旧 token 试一次，由服务端裁决', async () => {
    getToken.mockReturnValue('stale-token')
    isTokenExpiring.mockReturnValue(true)
    refreshAccessToken.mockRejectedValue(new Error('refresh endpoint down'))
    skillSync.mockResolvedValue(ipcSuccess())

    await runner.run({ sessionId: 11, syncUrl: '/v1/skills/sync-package?sessionId=11', workspace: '', syncId: 's-1', receivedAt: Date.now() })

    expect(skillSync).toHaveBeenCalledWith(11, expect.anything(), 'stale-token', expect.anything(), expect.anything())
    expect(reports[0]).toMatchObject({ success: true })
  })

  it('下载 401：换票后同一 syncId 重试一次成功', async () => {
    getToken.mockReturnValue('expired-token')
    isTokenExpiring.mockReturnValue(false)
    refreshAccessToken.mockResolvedValue('fresh-token')
    skillSync
      .mockResolvedValueOnce({ sessionId: 11, success: false, status: 401, stage: 'download', error: '401 json' })
      .mockResolvedValueOnce(ipcSuccess())

    await runner.run({ sessionId: 11, syncUrl: '/v1/skills/sync-package?sessionId=11', workspace: '', syncId: 's-1', receivedAt: Date.now() })

    expect(skillSync).toHaveBeenCalledTimes(2)
    expect(skillSync.mock.calls[1][2]).toBe('fresh-token')
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ success: true, syncId: 's-1' })
  })

  it('refresh 也失效：回报可读文案，不循环重试、不塞 401 JSON', async () => {
    getToken.mockReturnValue('expired-token')
    isTokenExpiring.mockReturnValue(false)
    refreshAccessToken.mockRejectedValue(new Error('refresh token expired'))
    skillSync.mockResolvedValue({ sessionId: 11, success: false, status: 401, stage: 'download', error: '{"code":401,"raw":"..."}' })

    await runner.run({ sessionId: 11, syncUrl: '/v1/skills/sync-package?sessionId=11', workspace: '', syncId: 's-1', receivedAt: Date.now() })

    expect(skillSync).toHaveBeenCalledTimes(1)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ success: false, error: SKILL_SYNC_AUTH_EXPIRED_ERROR, stage: 'download' })
  })

  it('重试一次仍 401：回报可读文案，不再第三次尝试', async () => {
    getToken.mockReturnValue('expired-token')
    isTokenExpiring.mockReturnValue(false)
    refreshAccessToken.mockResolvedValue('fresh-token')
    skillSync.mockResolvedValue({ sessionId: 11, success: false, status: 401, stage: 'download', error: '401' })

    await runner.run({ sessionId: 11, syncUrl: '/v1/skills/sync-package?sessionId=11', workspace: '', syncId: 's-1', receivedAt: Date.now() })

    expect(skillSync).toHaveBeenCalledTimes(2)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ success: false, error: SKILL_SYNC_AUTH_EXPIRED_ERROR })
  })

  it('同一 syncId 正在同步：忽略重发（重连补发去重）', async () => {
    getToken.mockReturnValue('ok-token')
    isTokenExpiring.mockReturnValue(false)
    skillSync.mockImplementation(() => new Promise<SkillSyncIpcResult>((resolve) => {
      setTimeout(() => resolve(ipcSuccess()), 20)
    }))

    const first = runner.run({ sessionId: 11, syncUrl: '/v1/skills/sync-package?sessionId=11', workspace: '', syncId: 's-1', receivedAt: Date.now() })
    // 重连补发同一 syncId：在途去重
    await runner.run({ sessionId: 11, syncUrl: '/v1/skills/sync-package?sessionId=11', workspace: '', syncId: 's-1', receivedAt: Date.now() })
    await first

    expect(skillSync).toHaveBeenCalledTimes(1)
    expect(reports).toHaveLength(1)
  })

  it('IPC 抛异常：回报 report 阶段失败，不向外抛出', async () => {
    getToken.mockReturnValue('ok-token')
    isTokenExpiring.mockReturnValue(false)
    skillSync.mockRejectedValue(new Error('ipc crashed'))

    await runner.run({ sessionId: 11, syncUrl: '/v1/skills/sync-package?sessionId=11', workspace: '', syncId: 's-1', receivedAt: Date.now() })

    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ success: false, error: 'ipc crashed', stage: 'report', syncId: 's-1' })
  })

  it('同步结束后不在途：可再次发起（新轮次）', async () => {
    getToken.mockReturnValue('ok-token')
    isTokenExpiring.mockReturnValue(false)
    skillSync.mockResolvedValue(ipcSuccess())

    await runner.run({ sessionId: 11, syncUrl: '/v1/skills/sync-package?sessionId=11', workspace: '', syncId: 's-1', receivedAt: Date.now() })
    await runner.run({ sessionId: 11, syncUrl: '/v1/skills/sync-package?sessionId=11', workspace: '', syncId: 's-2', receivedAt: Date.now() })

    expect(skillSync).toHaveBeenCalledTimes(2)
  })
})
