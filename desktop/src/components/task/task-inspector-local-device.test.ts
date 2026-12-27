// @vitest-environment jsdom
/**
 * 右侧边栏「工作区」板块：本地工作区任务会话展示绑定设备的平台图标与名称。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import ElementPlus from 'element-plus'

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useRoute: () => ({ query: {}, path: '/' }),
}))
vi.mock('../../composables/useSessionAutomation', () => ({
  useSessionAutomation: () => ({
    scheduledTasks: ref([]),
    signalWatchers: ref([]),
    scheduledLoading: ref(false),
    watchersLoading: ref(false),
    scheduledError: ref(false),
    watchersError: ref(false),
    refreshAll: vi.fn(async () => {}),
    refreshScheduledTasks: vi.fn(async () => {}),
    refreshSignalWatchers: vi.fn(async () => {}),
    applyScheduledTaskUpdate: vi.fn(),
    applySignalWatcherUpdate: vi.fn(),
  }),
}))
vi.mock('../../composables/useGitRepos', () => ({
  useGitRepos: () => ({
    repos: ref([]),
    multiRepoMode: ref(false),
    changedRepos: ref([]),
    unavailableRepos: ref([]),
    selectedRepoPath: ref(null),
    selectedRepo: ref(null),
    requestReady: ref(true),
    loading: ref(false),
    error: ref(null),
    refresh: vi.fn(async () => {}),
    selectRepo: vi.fn(),
  }),
}))
vi.mock('../../composables/useGitStatus', () => ({
  useGitStatus: () => ({
    loading: ref(false),
    error: ref(null),
    status: ref(null),
    files: ref([]),
    refresh: vi.fn(async () => {}),
    refreshRemote: vi.fn(async () => {}),
  }),
}))
vi.mock('../../composables/useGitOperations', () => ({
  useGitOperations: () => ({
    operation: ref(null),
    run: vi.fn(async () => {}),
  }),
}))
vi.mock('../../composables/useStreamWS', () => ({
  useStreamWS: () => ({ compactNow: vi.fn(async () => {}) }),
}))
vi.mock('../../composables/useTaskPanelPrefs', () => ({
  useTaskPanelPrefs: () => ({
    groupAliases: ref({}),
    loadPrefs: vi.fn(async () => {}),
  }),
}))
vi.mock('../../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api')>()
  return { ...actual, getSessionCompaction: vi.fn(async () => null) }
})
vi.mock('./SharedWorkspaceMembersDrawer.vue', () => ({
  default: { name: 'SharedWorkspaceMembersDrawer', props: ['visible', 'workspaceId'], render() { return null } },
}))
vi.mock('./TodoChecklist.vue', () => ({ default: { name: 'TodoChecklist', render() { return null } } }))
vi.mock('../agent/AgentBadge.vue', () => ({ default: { name: 'AgentBadge', render() { return null } } }))
vi.mock('../chat/AgentSwitcher.vue', () => ({ default: { name: 'AgentSwitcher', render() { return null } } }))
vi.mock('./SideTaskList.vue', () => ({ default: { name: 'SideTaskList', render() { return null } } }))
vi.mock('./SubagentList.vue', () => ({ default: { name: 'SubagentList', render() { return null } } }))
vi.mock('./SessionScheduledTasks.vue', () => ({ default: { name: 'SessionScheduledTasks', render() { return null } } }))
vi.mock('./SessionSignalWatchers.vue', () => ({ default: { name: 'SessionSignalWatchers', render() { return null } } }))
vi.mock('./GitChangeList.vue', () => ({ default: { name: 'GitChangeList', render() { return null } } }))
vi.mock('../chat/EnvVarsDrawer.vue', () => ({ default: { name: 'EnvVarsDrawer', render() { return null } } }))
vi.mock('../file-browser/FileTree.vue', () => ({ default: { name: 'FileTree', render() { return null } } }))

import TaskInspector from './TaskInspector.vue'
import { useSessionStore } from '../../stores/session'
import type { Session } from '../../stores/session/types'
import type { MyLocalDeviceVo } from '@mao/contracts'

function localSession(overrides: Partial<Session>): Session {
  return {
    id: '3001',
    agentId: '1',
    agentName: '编码',
    title: '检查服务',
    executionMode: 'LOCAL',
    status: 'ACTIVE',
    phase: 'IDLE',
    createdAt: '2026-12-27T10:00:00',
    updatedAt: '2026-12-27T10:00:00',
    messageCount: 1,
    elapsedMs: 0,
    running: false,
    workspace: '/root/.mao/workspaces/default',
    ...overrides,
  }
}

function localDevice(overrides: Partial<MyLocalDeviceVo>): MyLocalDeviceVo {
  return {
    deviceId: 'dev-1',
    deviceName: '书房 Mac',
    platform: 'darwin',
    online: true,
    lastClientType: 'cli',
    clientVersion: null,
    defaultWorkspace: null,
    lastSeenAt: '2026-12-27T10:00:00',
    current: false,
    removable: false,
    canCreateLocal: true,
    executorClientType: 'cli',
    ...overrides,
  }
}

let pinia: Pinia

interface MountOpts {
  sessionId?: string
  executionMode?: string
  workspace?: string
  isNewTask?: boolean
}

async function mount(opts: MountOpts = {}) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () => h(TaskInspector as never, {
      title: '检查服务',
      agentId: '1',
      agentName: '氛围编程',
      executionMode: opts.executionMode ?? 'LOCAL',
      workspace: opts.workspace ?? '/root/.mao/workspaces/default',
      sessionId: opts.sessionId ?? '3001',
      isNewTask: opts.isNewTask ?? false,
      fileProvider: null,
      phase: 'IDLE',
      panelCollapsed: false,
    } as never),
  })
  app.use(pinia)
  app.use(ElementPlus)
  app.config.warnHandler = () => {}
  app.mount(host)
  await nextTick()
  await nextTick()
  return { host, unmount: () => app.unmount() }
}

describe('TaskInspector 工作区板块：本地会话设备图标与名称', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    pinia = createPinia()
    setActivePinia(pinia)
  })

  it('已有本地会话展示设备平台图标与名称', async () => {
    const store = useSessionStore()
    store.upsertSessionEntity(localSession({
      targetDeviceId: 'dev-1',
      targetDeviceName: '书房 Mac',
      targetDeviceOnline: true,
      platform: 'darwin',
    }))
    store.myDevices = { localDevices: [localDevice({})], onlineClients: [] }
    const { host, unmount } = await mount()
    const row = host.querySelector('.workspace-device-row')
    expect(row).toBeTruthy()
    expect(row?.querySelector('.workspace-device-name')?.textContent?.trim()).toBe('书房 Mac')
    expect(row?.querySelector('svg.device-platform-icon')?.getAttribute('data-platform')).toBe('macos')
    expect(row?.querySelector('.workspace-device-offline')).toBeNull()
    unmount()
  })

  it('设备列表缺失时回落会话环境快照的平台图标，离线时给出状态', async () => {
    const store = useSessionStore()
    store.upsertSessionEntity(localSession({
      targetDeviceId: 'dev-9',
      targetDeviceName: 'build-box',
      targetDeviceOnline: false,
      platform: 'linux',
    }))
    const { host, unmount } = await mount()
    const row = host.querySelector('.workspace-device-row')
    expect(row?.querySelector('.workspace-device-name')?.textContent?.trim()).toBe('build-box')
    expect(row?.querySelector('svg.device-platform-icon')?.getAttribute('data-platform')).toBe('linux')
    expect(row?.querySelector('.workspace-device-offline')?.textContent?.trim()).toBe('离线')
    unmount()
  })

  it('未绑定设备的遗留本地会话不展示设备行', async () => {
    const store = useSessionStore()
    store.upsertSessionEntity(localSession({ targetDeviceId: null, targetDeviceName: null }))
    const { host, unmount } = await mount()
    expect(host.querySelector('.workspace-device-row')).toBeNull()
    unmount()
  })

  it('CLOUD 会话不展示设备行', async () => {
    const store = useSessionStore()
    store.upsertSessionEntity(localSession({
      executionMode: 'CLOUD',
      targetDeviceId: 'dev-1',
      targetDeviceName: '书房 Mac',
      platform: 'darwin',
    }))
    store.myDevices = { localDevices: [localDevice({})], onlineClients: [] }
    const { host, unmount } = await mount({ executionMode: 'CLOUD', workspace: '/cloud/project' })
    expect(host.querySelector('.workspace-device-row')).toBeNull()
    unmount()
  })

  it('新建本地任务展示输入区选中的设备', async () => {
    const store = useSessionStore()
    store.myDevices = {
      localDevices: [localDevice({
        deviceId: 'dev-win',
        deviceName: '办公室 Windows',
        platform: 'win32',
        online: true,
      })],
      onlineClients: [],
    }
    store.selectLocalDevice('dev-win')
    const { host, unmount } = await mount({
      sessionId: '',
      isNewTask: true,
      workspace: '',
    })
    const row = host.querySelector('.workspace-device-row')
    expect(row?.querySelector('.workspace-device-name')?.textContent?.trim()).toBe('办公室 Windows')
    expect(row?.querySelector('svg.device-platform-icon')?.getAttribute('data-platform')).toBe('windows')
    unmount()
  })
})
