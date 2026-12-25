// LocalDeviceWorkspacePicker 设备切换竞态：快速切设备时，后返回的旧设备工作区不得覆盖当前设备。
// @vitest-environment jsdom
import { createApp, h, nextTick, reactive } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sessionStore = reactive({
  myDevices: { localDevices: [] as any[], onlineClients: [] as any[] },
  selectedLocalDeviceId: null as string | null,
  deviceLocalWorkspaces: [] as any[],
  fetchMyDevices: vi.fn(async () => sessionStore.myDevices),
  selectedLocalDevice: vi.fn(() => sessionStore.myDevices.localDevices.find(
    (item: any) => item.deviceId === sessionStore.selectedLocalDeviceId,
  ) ?? null),
  canCreateLocalDevices: vi.fn(() => sessionStore.myDevices.localDevices.filter((item: any) => item.canCreateLocal)),
  selectLocalDevice: vi.fn((deviceId: string | null) => {
    if (sessionStore.selectedLocalDeviceId !== deviceId) sessionStore.deviceLocalWorkspaces = []
    sessionStore.selectedLocalDeviceId = deviceId
  }),
  fetchDeviceLocalWorkspaces: vi.fn(),
})

vi.mock('../../stores/session', () => ({ useSessionStore: () => sessionStore }))
vi.mock('../../utils/device-info', () => ({ getLocalDeviceId: vi.fn(async () => 'dev-a') }))
vi.mock('../../utils/platform', () => ({ isElectronClient: () => false }))

import LocalDeviceWorkspacePicker from './LocalDeviceWorkspacePicker.vue'

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
  await nextTick()
}

const device = (deviceId: string, overrides: Record<string, unknown> = {}) => ({
  deviceId,
  deviceName: deviceId,
  canCreateLocal: true,
  online: true,
  current: false,
  ...overrides,
})

const workspace = (path: string) => ({ workspace: path, name: path, isDefault: true, sessionCount: 0 })

describe('LocalDeviceWorkspacePicker 设备切换竞态', () => {
  let host: HTMLElement | null = null

  beforeEach(() => {
    sessionStore.myDevices = { localDevices: [], onlineClients: [] }
    sessionStore.selectedLocalDeviceId = null
    sessionStore.deviceLocalWorkspaces = []
    sessionStore.fetchDeviceLocalWorkspaces.mockReset()
    sessionStore.selectLocalDevice.mockClear()
  })

  afterEach(() => {
    host?.remove()
    host = null
  })

  it('切到没有可用工作区的远程设备时，清掉本机留下的工作区路径', async () => {
    const emitted: string[] = []
    host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(LocalDeviceWorkspacePicker as any, {
        modelValue: '/Users/me/local-picked',
        'onUpdate:modelValue': (value: string) => { emitted.push(value) },
      }),
    })
    app.mount(host)
    await flush()

    sessionStore.myDevices = {
      localDevices: [device('dev-a', { current: true }), device('dev-b')],
      onlineClients: [],
    }
    await flush()
    sessionStore.fetchDeviceLocalWorkspaces.mockResolvedValueOnce([])

    const buttons = Array.from(host.querySelectorAll('.ldw-device')) as HTMLButtonElement[]
    buttons[1].click()
    await flush()
    expect(emitted.at(-1)).toBe('')
    app.unmount()
  })

  it('后返回的旧设备工作区不得覆盖当前选中设备', async () => {
    const emitted: string[] = []
    host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(LocalDeviceWorkspacePicker as any, {
        modelValue: '',
        'onUpdate:modelValue': (value: string) => { emitted.push(value) },
      }),
    })
    app.mount(host)
    await flush()

    sessionStore.myDevices = {
      localDevices: [device('dev-a', { current: true }), device('dev-b')],
      onlineClients: [],
    }
    await flush()

    let resolveA!: (v: any) => void
    let resolveB!: (v: any) => void
    sessionStore.fetchDeviceLocalWorkspaces.mockImplementation((deviceId: string) => {
      return new Promise((resolve) => {
        if (deviceId === 'dev-a') resolveA = resolve
        else resolveB = resolve
      })
    })

    const buttons = Array.from(host.querySelectorAll('.ldw-device')) as HTMLButtonElement[]
    expect(buttons).toHaveLength(2)
    // 先点 B，再点回 A
    buttons[1].click()
    await flush()
    buttons[0].click()
    await flush()
    expect(sessionStore.selectedLocalDeviceId).toBe('dev-a')

    // A 的第二次请求先返回，B 的旧请求后返回
    resolveA([workspace('/remote/a2')])
    await flush()
    expect(emitted.at(-1)).toBe('/remote/a2')

    resolveB([workspace('/remote/b')])
    await flush()
    expect(sessionStore.selectedLocalDeviceId).toBe('dev-a')
    expect(emitted.at(-1)).toBe('/remote/a2')
    app.unmount()
  })

  it('工作区行与云端列表同款头像位，并按任务数展示', async () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(LocalDeviceWorkspacePicker as any, { modelValue: '' }),
    })
    app.mount(host)
    await flush()

    sessionStore.myDevices = {
      localDevices: [device('dev-a', { platform: 'darwin', current: true })],
      onlineClients: [],
    }
    await flush()
    const items = [
      { workspace: '/Users/me/workspace', name: 'workspace', isDefault: false, sessionCount: 9 },
      { workspace: '/Users/me/default', name: '默认目录', isDefault: true, sessionCount: 0 },
    ]
    sessionStore.fetchDeviceLocalWorkspaces.mockResolvedValueOnce(items)
    const deviceButton = host.querySelector('.ldw-device') as HTMLButtonElement
    deviceButton.click()
    sessionStore.deviceLocalWorkspaces = items
    await flush()

    const rows = Array.from(host.querySelectorAll('.ldw-workspace'))
    expect(rows).toHaveLength(2)
    expect(rows[0].querySelector('.pp-avatar svg')).toBeTruthy()
    expect(rows[0].querySelector('.pp-avatar')?.classList.contains('tone-violet')).toBe(true)
    expect(rows[0].querySelector('.pp-avatar svg')?.getAttribute('data-platform')).toBe('macos')
    expect(rows[0].querySelector('.pp-item-name')?.textContent).toBe('workspace')
    expect(rows[0].querySelector('.ldw-workspace-path .ldw-path-prefix')?.textContent).toBe('/Users/me')
    expect(rows[0].querySelector('.ldw-workspace-path .ldw-path-tail')?.textContent).toBe('/workspace')
    expect(rows[0].getAttribute('title')).toBe('/Users/me/workspace')
    expect(rows[0].querySelector('.pp-item-meta')?.textContent).toContain('9 个任务')
    expect(rows[1].querySelector('.pp-avatar svg')).toBeTruthy()
    expect(rows[1].querySelector('.ldw-workspace-path .ldw-path-prefix')?.textContent).toBe('/Users/me')
    expect(rows[1].querySelector('.ldw-workspace-path .ldw-path-tail')?.textContent).toBe('/default')
    expect(rows[1].getAttribute('title')).toBe('/Users/me/default')
    expect(rows[1].querySelector('.pp-item-meta')?.textContent).toBe('')
    app.unmount()
  })

  it('工作区默认头像按所选设备平台显示图标，未知平台回落文件夹', async () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(LocalDeviceWorkspacePicker as any, { modelValue: '' }),
    })
    app.mount(host)
    await flush()

    sessionStore.myDevices = {
      localDevices: [
        device('dev-win', { platform: 'win32', current: true }),
        device('dev-other', { platform: 'freebsd' }),
      ],
      onlineClients: [],
    }
    await flush()
    const items = [{ workspace: 'C:\\work\\proj', name: 'proj', isDefault: true, sessionCount: 1 }]
    const buttons = Array.from(host.querySelectorAll('.ldw-device')) as HTMLButtonElement[]

    sessionStore.fetchDeviceLocalWorkspaces.mockResolvedValueOnce(items)
    buttons[0].click()
    sessionStore.deviceLocalWorkspaces = items
    await flush()
    const winRow = host.querySelector('.ldw-workspace') as HTMLElement
    expect(winRow.querySelector('.pp-avatar')?.classList.contains('tone-cyan')).toBe(true)
    expect(winRow.querySelector('.pp-avatar svg')?.getAttribute('data-platform')).toBe('windows')

    sessionStore.fetchDeviceLocalWorkspaces.mockResolvedValueOnce(items)
    buttons[1].click()
    sessionStore.deviceLocalWorkspaces = items
    await flush()
    const otherRow = host.querySelector('.ldw-workspace') as HTMLElement
    expect(otherRow.querySelector('.pp-avatar svg.device-platform-icon')).toBeNull()
    expect(otherRow.querySelector('.pp-avatar svg.pp-avatar-icon')).toBeTruthy()
    app.unmount()
  })

  it('设备行按平台渲染类型图标（macOS / Windows）', async () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(LocalDeviceWorkspacePicker as any, { modelValue: '' }),
    })
    app.mount(host)
    await flush()

    sessionStore.myDevices = {
      localDevices: [
        device('dev-mac', { platform: 'darwin', current: true }),
        device('dev-win', { platform: 'win32' }),
      ],
      onlineClients: [],
    }
    await flush()

    const icons = Array.from(host.querySelectorAll('.ldw-device .ldw-device-icon'))
    expect(icons.map((icon) => icon.getAttribute('data-platform'))).toEqual(['macos', 'windows'])
    app.unmount()
  })

  it('选中路径不在设备工作区列表时置顶显示当前目录', async () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(LocalDeviceWorkspacePicker as any, { modelValue: '/Users/me/bookly' }),
    })
    app.mount(host)
    await flush()

    sessionStore.myDevices = {
      localDevices: [device('dev-a', { platform: 'darwin', current: true })],
      onlineClients: [],
    }
    await flush()
    const items = [
      { workspace: '/Users/me/workspace', name: 'workspace', isDefault: false, sessionCount: 9 },
      { workspace: '/Users/me/yangjiayi', name: 'yangjiayi', isDefault: false, sessionCount: 1 },
    ]
    sessionStore.fetchDeviceLocalWorkspaces.mockResolvedValueOnce(items)
    const deviceButton = host.querySelector('.ldw-device') as HTMLButtonElement
    deviceButton.click()
    sessionStore.deviceLocalWorkspaces = items
    await flush()

    const pinned = host.querySelector('.ldw-workspace-pinned') as HTMLButtonElement
    expect(pinned).toBeTruthy()
    expect(pinned.classList.contains('on')).toBe(true)
    expect(pinned.querySelector('.pp-avatar svg')?.getAttribute('data-platform')).toBe('macos')
    expect(pinned.querySelector('.pp-item-name')?.textContent).toBe('bookly')
    expect(pinned.querySelector('.ldw-workspace-path .ldw-path-prefix')?.textContent).toBe('/Users/me')
    expect(pinned.querySelector('.ldw-workspace-path .ldw-path-tail')?.textContent).toBe('/bookly')
    expect(pinned.getAttribute('title')).toBe('/Users/me/bookly')
    expect(pinned.querySelector('.pp-item-meta')?.textContent).toBe('当前目录')
    const rows = Array.from(host.querySelectorAll('.ldw-workspace'))
    expect(rows).toHaveLength(3)
    expect(rows.filter((row) => row.classList.contains('on'))).toHaveLength(1)
    app.unmount()
  })

  it('选中路径已在列表中时不重复置顶', async () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(LocalDeviceWorkspacePicker as any, { modelValue: '/Users/me/workspace' }),
    })
    app.mount(host)
    await flush()

    sessionStore.myDevices = {
      localDevices: [device('dev-a', { platform: 'darwin', current: true })],
      onlineClients: [],
    }
    await flush()
    const items = [
      { workspace: '/Users/me/workspace', name: 'workspace', isDefault: false, sessionCount: 9 },
      { workspace: '/Users/me/yangjiayi', name: 'yangjiayi', isDefault: false, sessionCount: 1 },
    ]
    sessionStore.fetchDeviceLocalWorkspaces.mockResolvedValueOnce(items)
    const deviceButton = host.querySelector('.ldw-device') as HTMLButtonElement
    deviceButton.click()
    sessionStore.deviceLocalWorkspaces = items
    await flush()

    expect(host.querySelector('.ldw-workspace-pinned')).toBeNull()
    const rows = Array.from(host.querySelectorAll('.ldw-workspace'))
    expect(rows).toHaveLength(2)
    expect(rows.find((row) => row.classList.contains('on'))?.querySelector('.pp-item-name')?.textContent).toBe('workspace')
    app.unmount()
  })

  it('空列表但已选新目录时展示置顶行，不报没有可用工作区', async () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(LocalDeviceWorkspacePicker as any, { modelValue: '/Users/me/bookly' }),
    })
    app.mount(host)
    await flush()

    sessionStore.myDevices = {
      localDevices: [device('dev-a', { platform: 'darwin', current: true })],
      onlineClients: [],
    }
    await flush()
    sessionStore.fetchDeviceLocalWorkspaces.mockResolvedValueOnce([])
    const deviceButton = host.querySelector('.ldw-device') as HTMLButtonElement
    deviceButton.click()
    sessionStore.deviceLocalWorkspaces = []
    await flush()

    expect(host.querySelector('.ldw-empty')).toBeNull()
    expect(host.querySelector('.ldw-workspace-pinned .pp-item-name')?.textContent).toBe('bookly')
    app.unmount()
  })

  it('切换设备加载期间保留当前工作区列表，不换成骨架', async () => {
    const itemsA = [
      { workspace: '/remote/a1', name: 'a1', isDefault: false, sessionCount: 2 },
      { workspace: '/remote/a2', name: 'a2', isDefault: true, sessionCount: 0 },
      { workspace: '/remote/a3', name: 'a3', isDefault: false, sessionCount: 8 },
    ]
    const itemsB = [
      { workspace: '/remote/b1', name: 'windows', isDefault: false, sessionCount: 2 },
    ]
    sessionStore.myDevices = {
      localDevices: [device('dev-a', { current: true }), device('dev-b')],
      onlineClients: [],
    }
    sessionStore.fetchDeviceLocalWorkspaces.mockImplementation(async (deviceId: string) => {
      const items = deviceId === 'dev-b' ? itemsB : itemsA
      sessionStore.deviceLocalWorkspaces = items
      return items
    })

    host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(LocalDeviceWorkspacePicker as any, { modelValue: '' }),
    })
    app.mount(host)
    await flush()

    expect(Array.from(host.querySelectorAll('.ldw-workspace .pp-item-name')).map((el) => el.textContent)).toEqual(['a1', 'a2', 'a3'])

    let resolveB!: (value: typeof itemsB) => void
    sessionStore.fetchDeviceLocalWorkspaces.mockImplementation((deviceId: string) => {
      if (deviceId !== 'dev-b') {
        sessionStore.deviceLocalWorkspaces = itemsA
        return Promise.resolve(itemsA)
      }
      return new Promise((resolve) => { resolveB = resolve })
    })

    const buttons = Array.from(host.querySelectorAll('.ldw-device')) as HTMLButtonElement[]
    buttons[1].click()
    await flush()

    expect(host.querySelector('.ldw-workspace-pane')?.classList.contains('is-switching')).toBe(true)
    expect(host.querySelectorAll('.pp-skeleton')).toHaveLength(0)
    expect(Array.from(host.querySelectorAll('.ldw-workspace .pp-item-name')).map((el) => el.textContent)).toEqual(['a1', 'a2', 'a3'])
    expect((host.querySelector('.ldw-workspace') as HTMLButtonElement).disabled).toBe(true)

    sessionStore.deviceLocalWorkspaces = itemsB
    resolveB(itemsB)
    await flush()

    expect(host.querySelector('.ldw-workspace-pane')?.classList.contains('is-switching')).toBe(false)
    expect(Array.from(host.querySelectorAll('.ldw-workspace .pp-item-name')).map((el) => el.textContent)).toEqual(['windows'])
    app.unmount()
  })

  it('再点当前设备不重新拉取工作区', async () => {
    const itemsA = [
      { workspace: '/remote/a1', name: 'a1', isDefault: true, sessionCount: 0 },
    ]
    sessionStore.myDevices = {
      localDevices: [device('dev-a', { current: true }), device('dev-b')],
      onlineClients: [],
    }
    sessionStore.fetchDeviceLocalWorkspaces.mockImplementation(async () => {
      sessionStore.deviceLocalWorkspaces = itemsA
      return itemsA
    })

    host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(LocalDeviceWorkspacePicker as any, { modelValue: '' }),
    })
    app.mount(host)
    await flush()

    const calls = sessionStore.fetchDeviceLocalWorkspaces.mock.calls.length
    const current = host.querySelector('.ldw-device') as HTMLButtonElement
    current.click()
    await flush()
    expect(sessionStore.fetchDeviceLocalWorkspaces.mock.calls.length).toBe(calls)
    expect(host.querySelectorAll('.pp-skeleton')).toHaveLength(0)
    app.unmount()
  })
})
