// @vitest-environment jsdom
/**
 * 共享会话检查器的「成员」入口：按文字宽度横排，不复用 22px 复制按钮。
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

function session(id: string, sharedWorkspaceId?: number | null): Session {
  return {
    id,
    agentId: '1',
    agentName: '编码',
    title: '你好',
    executionMode: 'CLOUD',
    status: 'ACTIVE',
    phase: 'IDLE',
    createdAt: '2026-12-24T16:11:00',
    updatedAt: '2026-12-24T16:11:00',
    messageCount: 1,
    elapsedMs: 0,
    running: false,
    sharedWorkspaceId: sharedWorkspaceId ?? null,
  }
}

let pinia: Pinia

async function mount(sessionId: string) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () => h(TaskInspector as never, {
      title: '你好',
      agentId: '1',
      agentName: '氛围编程',
      executionMode: 'CLOUD',
      sessionId,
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

describe('TaskInspector 共享工作区成员入口', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    pinia = createPinia()
    setActivePinia(pinia)
  })

  it('共享会话的成员按钮与工作区标题同一行，且不使用复制图标按钮', async () => {
    useSessionStore().upsertSessionEntity(session('2140', 1))
    const { host, unmount } = await mount('2140')
    const btn = host.querySelector('.workspace-members-btn') as HTMLButtonElement | null
    expect(btn).toBeTruthy()
    expect(btn!.textContent?.trim()).toBe('成员')
    expect(btn!.classList.contains('workspace-copy-btn')).toBe(false)
    expect(btn!.getAttribute('aria-label')).toBe('管理共享工作区成员')
    const row = btn!.closest('.card-eyebrow-row')
    expect(row?.querySelector('.card-eyebrow')?.textContent).toBe('工作区')
    unmount()
  })

  it('普通会话不显示成员按钮', async () => {
    useSessionStore().upsertSessionEntity(session('2265'))
    const { host, unmount } = await mount('2265')
    expect(host.querySelector('.workspace-members-btn')).toBeNull()
    unmount()
  })
})
