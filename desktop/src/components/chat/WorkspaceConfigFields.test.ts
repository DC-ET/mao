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
  selectLocalDevice: vi.fn((deviceId: string | null) => { sessionStore.selectedLocalDeviceId = deviceId }),
  fetchDeviceLocalWorkspaces: vi.fn(async () => sessionStore.deviceLocalWorkspaces),
})

vi.mock('../../stores/session', () => ({ useSessionStore: () => sessionStore }))
vi.mock('../../utils/device-info', () => ({ getLocalDeviceId: vi.fn(async () => 'dev-a') }))
vi.mock('../../utils/platform', () => ({ isElectronClient: () => true }))

import WorkspaceConfigFields from './WorkspaceConfigFields.vue'

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
  await nextTick()
}

describe('WorkspaceConfigFields 选择其他目录', () => {
  let host: HTMLElement | null = null

  beforeEach(() => {
    sessionStore.myDevices = {
      localDevices: [{
        deviceId: 'dev-a',
        deviceName: '本机',
        canCreateLocal: true,
        online: true,
        current: true,
        platform: 'darwin',
      }],
      onlineClients: [],
    }
    sessionStore.selectedLocalDeviceId = 'dev-a'
    sessionStore.deviceLocalWorkspaces = [
      { workspace: '/Users/me/workspace', name: 'workspace', isDefault: false, sessionCount: 9 },
    ]
    sessionStore.fetchDeviceLocalWorkspaces.mockResolvedValue(sessionStore.deviceLocalWorkspaces)
  })

  afterEach(() => {
    host?.remove()
    host = null
    delete (window as any).electronAPI
  })

  async function mountFields(onPicked: () => void, onWorkspace: (value: string) => void) {
    host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(WorkspaceConfigFields as any, {
        executionMode: 'LOCAL',
        workspace: '/Users/me/workspace',
        onLocalDirectoryPicked: onPicked,
        'onUpdate:workspace': onWorkspace,
      }),
    })
    app.mount(host)
    await flush()
    return app
  }

  it('原生对话框选成功后上抛路径并通知收起面板', async () => {
    const picked: string[] = []
    let closed = 0
    ;(window as any).electronAPI = {
      selectDirectory: vi.fn(async () => '/Users/me/bookly'),
    }
    const app = await mountFields(() => { closed++ }, (value) => { picked.push(value) })

    const button = host!.querySelector('.ws-local-pick') as HTMLButtonElement
    expect(button).toBeTruthy()
    button.click()
    await flush()

    expect(picked.at(-1)).toBe('/Users/me/bookly')
    expect(closed).toBe(1)
    app.unmount()
  })

  it('取消原生对话框时不改工作区，也不收起面板', async () => {
    const picked: string[] = []
    let closed = 0
    ;(window as any).electronAPI = {
      selectDirectory: vi.fn(async () => null),
    }
    const app = await mountFields(() => { closed++ }, (value) => { picked.push(value) })

    const button = host!.querySelector('.ws-local-pick') as HTMLButtonElement
    button.click()
    await flush()

    expect(picked).toEqual([])
    expect(closed).toBe(0)
    app.unmount()
  })
})
