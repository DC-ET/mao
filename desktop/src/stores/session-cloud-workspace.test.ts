import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useSessionStore } from './session'
import { api } from '../api'

vi.mock('../api', () => ({
  api: {
    get: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    post: vi.fn(),
  },
}))

const mockPost = vi.mocked(api.post)

function mockCreated(id = '9'): void {
  mockPost.mockResolvedValue({
    data: { id, agentId: '1', agentName: 'a', executionMode: 'CLOUD', workspace: '/root/7/123' },
  } as never)
}

/** CLOUD 新建会话 payload（技术方案 2026-10-29：总览「用于新任务」带入显式工作区） */
describe('session store createSession CLOUD 显式工作区', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    mockPost.mockReset()
  })

  it('带入的绝对路径原样进入 payload（不再被 CLOUD 分支丢弃）', async () => {
    const store = useSessionStore()
    mockCreated()
    await store.createSession('1', 'CLOUD', '/root/7/123')
    const [url, payload] = mockPost.mock.calls[0] as [string, Record<string, unknown>]
    expect(url).toBe('/sessions')
    expect(payload.workspace).toBe('/root/7/123')
  })

  it('常规新建态（无显式路径）不写 workspace，走后端自动建目录', async () => {
    const store = useSessionStore()
    mockCreated()
    await store.createSession('1', 'CLOUD', undefined, undefined, undefined, undefined, 'demo', 'existing')
    const [, payload] = mockPost.mock.calls[0] as [string, Record<string, unknown>]
    expect(payload.workspace).toBeUndefined()
    expect(payload.workspaceMode).toBe('existing')
    expect(payload.cloudProjectKey).toBe('demo')
  })

  it('git 克隆模式互斥：即使传入路径也不写 workspace（否则后端跳过 clone）', async () => {
    const store = useSessionStore()
    mockCreated()
    await store.createSession('1', 'CLOUD', '/root/7/123', undefined, undefined, undefined, undefined, 'git', 'https://git.example.com/x/y.git')
    const [, payload] = mockPost.mock.calls[0] as [string, Record<string, unknown>]
    expect(payload.workspace).toBeUndefined()
    expect(payload.gitCloneUrl).toBe('https://git.example.com/x/y.git')
  })

  it('LOCAL 模式仍写 workspace（行为不回退）', async () => {
    const store = useSessionStore()
    mockPost.mockResolvedValue({ data: { id: '9', executionMode: 'LOCAL', workspace: '/Users/x/p' } } as never)
    await store.createSession('1', 'LOCAL', '/Users/x/p')
    const [, payload] = mockPost.mock.calls[0] as [string, Record<string, unknown>]
    expect(payload.workspace).toBe('/Users/x/p')
  })
})

/** 技术方案 2026-11-03：新建会话自报客户端形态来源（admin 按来源筛选）。 */
describe('session store createSession 自报客户端形态来源', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    mockPost.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function payloadOf(): Record<string, unknown> {
    const [, payload] = mockPost.mock.calls[0] as [string, Record<string, unknown>]
    return payload
  }

  it('Electron 桌面壳 → desktop', async () => {
    vi.stubGlobal('window', { electronAPI: {} })
    const store = useSessionStore()
    mockCreated()
    await store.createSession('1', 'CLOUD')
    expect(payloadOf().source).toBe('desktop')
  })

  it('安卓 Capacitor 壳 → android', async () => {
    vi.stubGlobal('window', {
      Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android' },
    })
    const store = useSessionStore()
    mockCreated()
    await store.createSession('1', 'CLOUD')
    expect(payloadOf().source).toBe('android')
  })

  it('浏览器（无 Electron / Capacitor 注入）→ web', async () => {
    const store = useSessionStore()
    mockCreated()
    await store.createSession('1', 'CLOUD')
    expect(payloadOf().source).toBe('web')
  })
})

describe('第七轮审查：cloudProjectsCache 登出不失效（reset 未清）', () => {
  const bugIt = it
  const mockGet = vi.mocked(api.get)

  bugIt('reset() 后 fetchCloudProjects 必须重新请求，不得回显上一账号缓存', async () => {
    setActivePinia(createPinia())
    mockGet.mockReset()
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: [{ name: 'a-proj', path: '/root/111/projects/a-proj', isGit: false }],
    } as never)
    mockGet.mockResolvedValueOnce({ data: [] } as never)
    const first = await store.fetchCloudProjects()
    expect(first.map((p: { name: string }) => p.name)).toEqual(['a-proj'])

    store.reset()

    mockGet.mockResolvedValueOnce({
      data: [{ name: 'b-proj', path: '/root/222/projects/b-proj', isGit: false }],
    } as never)
    mockGet.mockResolvedValueOnce({ data: [] } as never)
    const second = await store.fetchCloudProjects()
    expect(mockGet).toHaveBeenCalledTimes(4)
    expect(second.map((p: { name: string }) => p.name)).toEqual(['b-proj'])
  })
})

describe('共享工作区条目的最近使用时间', () => {
  const mockGet = vi.mocked(api.get)

  it('把 /shared-workspaces 返回的 lastUsedAt 带进 cloudProjects 供选择器排序', async () => {
    setActivePinia(createPinia())
    mockGet.mockReset()
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({ data: [] } as never)
    mockGet.mockResolvedValueOnce({
      data: [{
        id: 5,
        name: '协作区',
        workspacePath: '/root/shared-workspaces/5',
        avatarUrl: null,
        role: 'ADMIN',
        lastUsedAt: '2026-12-24 10:00:00',
      }],
    } as never)

    const projects = await store.fetchCloudProjects()
    expect(projects).toHaveLength(1)
    expect(projects[0]).toMatchObject({
      kind: 'shared',
      sharedWorkspaceId: 5,
      lastUsedAt: '2026-12-24 10:00:00',
    })
  })
})
