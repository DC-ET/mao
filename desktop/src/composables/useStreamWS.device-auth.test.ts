import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PAGE_VERSION } from '../utils/client-version'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('../utils/auth-storage', () => ({
  getToken: () => 'test-token',
}))
vi.mock('../api', () => ({
  api: {
    get: vi.fn().mockResolvedValue({ data: [] }),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}))
vi.mock('../utils/localSkills', () => ({ collectLocalUnsyncedSkills: vi.fn(async () => []) }))
vi.mock('../utils/agentsMd', () => ({ collectAgentsMdContent: vi.fn(async () => undefined) }))

const sockets: FakeWebSocket[] = []

class FakeWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  readyState = FakeWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((e: { target: unknown; data: string }) => void) | null = null
  onclose: ((e: { target: unknown }) => void) | null = null
  onerror: (() => void) | null = null
  readonly sent: Array<Record<string, unknown>> = []
  readonly url: string
  autoAck = true

  constructor(url: string) {
    this.url = url
    sockets.push(this)
  }

  open() {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
    if (this.autoAck) this.message({ type: 'connected', data: { userId: 7 } })
  }

  message(payload: Record<string, unknown>) {
    this.onmessage?.({ target: this, data: JSON.stringify(payload) })
  }

  send(data: string) {
    this.sent.push(JSON.parse(data))
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.({ target: this })
  }
}

;(globalThis as any).WebSocket = FakeWebSocket

// Electron 形态：window.electronAPI 注入 getDeviceInfo（其余桥接方法缺省时空转）
const getDeviceInfo = vi.fn(async () => ({ id: 'dev-electron', name: 'Mac A', platform: 'darwin' }))
const getAppVersion = vi.fn(async () => '0.0.532')
const windowStub = new EventTarget() as unknown as Record<string, unknown>
windowStub.electronAPI = { getDeviceInfo, getAppVersion }
Object.defineProperty(globalThis, 'window', {
  value: windowStub, writable: true, configurable: true,
})

const { useStreamWS } = await import('./useStreamWS')

beforeEach(() => {
  setActivePinia(createPinia())
  sockets.length = 0
})

afterEach(() => {
  useStreamWS().disconnect()
  sockets.length = 0
})

// 技术方案 2026-11-05 §4.2：Electron 首帧 auth 携带本机设备身份，服务端据此登记可定向投递的执行连接
describe('useStreamWS Electron auth device', () => {
  it('sends device identity in the first auth frame', async () => {
    const { connect } = useStreamWS()
    const pending = connect()
    sockets[0].open()
    await pending
    await new Promise((r) => setTimeout(r, 0))

    expect(getDeviceInfo).toHaveBeenCalled()
    const auth = sockets[0].sent.find((m) => m.type === 'auth')
    expect(auth).toBeDefined()
    expect(auth).toMatchObject({
      client: 'electron',
      device: { id: 'dev-electron', name: 'Mac A', platform: 'darwin' },
      // 客户端能力声明（技术方案 2026-11-18 D2）：renderer 有 file_op 执行器，显式声明走分层投递档 1
      capabilities: ['file_op', 'file_op_write', 'local_multi_session'],
      clientVersion: '0.0.532',
    })
    // 首帧必须是 auth：设备身份在 IPC 异步返回后才发，期间不得有业务帧抢先
    expect(sockets[0].sent[0]?.type).toBe('auth')
  })

  it('browser auth frame does not declare capabilities', async () => {
    // 浏览器 clientType 为 browser，本就不是文件投递候选，capabilities 保持缺省（空集）
    const electronWindow = (globalThis as any).window
    ;(globalThis as any).window = new EventTarget()
    try {
      const { connect } = useStreamWS()
      const pending = connect()
      sockets[0].open()
      await pending

      const auth = sockets[0].sent.find((m) => m.type === 'auth')
      expect(auth).toBeDefined()
      expect((auth as { client?: string }).client).toBe('browser')
      expect((auth as { capabilities?: unknown }).capabilities).toBeUndefined()
      expect((auth as { clientVersion?: string }).clientVersion).toBe(PAGE_VERSION)
    } finally {
      ;(globalThis as any).window = electronWindow
    }
  })

  it('declares attachment_upload only when the localSaveAttachment bridge exists', async () => {
    const electronWindow = (globalThis as any).window
    const stub = new EventTarget() as unknown as Record<string, unknown>
    stub.electronAPI = { getDeviceInfo, getAppVersion, localSaveAttachment: vi.fn() }
    ;(globalThis as any).window = stub
    try {
      const { connect } = useStreamWS()
      const pending = connect()
      sockets[0].open()
      await pending
      await new Promise((r) => setTimeout(r, 0))
      const auth = sockets[0].sent.find((m) => m.type === 'auth') as { capabilities?: string[] } | undefined
      expect(auth?.capabilities).toContain('attachment_upload')
    } finally {
      ;(globalThis as any).window = electronWindow
    }
  })
})

describe('useStreamWS git_op capability', () => {
  const GIT_BRIDGES = [
    'gitRepos', 'gitStatus', 'refreshGitStatus', 'gitFileDiff', 'gitLog', 'gitCommitInput',
    'gitCommit', 'gitPull', 'gitPush', 'gitFetch', 'gitSwitchBranch', 'gitStashOp',
    'gitDiscard', 'gitStage', 'gitUnstage', 'gitBranches', 'gitStashes', 'gitRemotes',
    'gitCommitFiles', 'gitCommitFileDiff', 'gitBranchCompare', 'gitBranchCompareFileDiff',
  ]

  it('declares git_op only when every git bridge exists', async () => {
    const electronWindow = (globalThis as any).window
    const full: Record<string, unknown> = { getDeviceInfo, getAppVersion }
    for (const name of GIT_BRIDGES) full[name] = vi.fn()
    const stub = new EventTarget() as unknown as Record<string, unknown>
    stub.electronAPI = full
    ;(globalThis as any).window = stub
    try {
      const { connect } = useStreamWS()
      const pending = connect()
      sockets[0].open()
      await pending
      await new Promise((r) => setTimeout(r, 0))
      const auth = sockets[0].sent.find((m) => m.type === 'auth') as { capabilities?: string[] } | undefined
      expect(auth?.capabilities).toContain('git_op')
    } finally {
      ;(globalThis as any).window = electronWindow
    }
  })

  it('does not declare git_op when any git bridge is missing (old shell)', async () => {
    const electronWindow = (globalThis as any).window
    const partial: Record<string, unknown> = { getDeviceInfo, getAppVersion }
    for (const name of GIT_BRIDGES.filter((n) => n !== 'gitStage')) partial[name] = vi.fn()
    const stub = new EventTarget() as unknown as Record<string, unknown>
    stub.electronAPI = partial
    ;(globalThis as any).window = stub
    try {
      const { connect } = useStreamWS()
      const pending = connect()
      sockets[0].open()
      await pending
      await new Promise((r) => setTimeout(r, 0))
      const auth = sockets[0].sent.find((m) => m.type === 'auth') as { capabilities?: string[] } | undefined
      expect(auth?.capabilities).not.toContain('git_op')
    } finally {
      ;(globalThis as any).window = electronWindow
    }
  })
})
