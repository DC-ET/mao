// @vitest-environment jsdom
/**
 * 侧边栏 Git 页签（技术方案 2026-12-28 §4.5.3 / §4.7.3）：
 * - 两分区只读（不传 showStageActions）；
 * - 一步提交按暂存区判定 scope 与确认文案（有暂存只提暂存，无暂存沿用全部文案）；
 * - 拉取 / 推送不额外传 scope（union 元组不能多传第三参）；
 * - 切仓库清空 staged / unstaged 清单。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import ElementPlus from 'element-plus'

const hoisted = vi.hoisted(() => ({
  confirm: vi.fn(),
  git: {
    files: [] as any[],
    stagedFiles: [] as any[],
    unstagedFiles: [] as any[],
    stagingSupported: false,
    status: null as any,
    initialMultiRepo: false,
    initialRepoPath: null as string | null,
    runCalls: [] as unknown[][],
    props: null as Record<string, any> | null,
    repos: null as {
      multiRepoMode: { value: boolean }
      selectedRepoPath: { value: string | null }
    } | null,
  },
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useRoute: () => ({ query: {}, path: '/' }),
}))

// element-plus 保留真实实现（模板用大量组件），只替换 ElMessageBox.confirm 为可断言的桩
vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<any>()
  return { ...actual, ElMessageBox: { ...actual.ElMessageBox, confirm: hoisted.confirm } }
})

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
  useGitRepos: () => {
    const multiRepoMode = ref(hoisted.git.initialMultiRepo)
    const selectedRepoPath = ref<string | null>(hoisted.git.initialRepoPath)
    hoisted.git.repos = { multiRepoMode, selectedRepoPath }
    return {
      repos: ref([]),
      multiRepoMode,
      changedRepos: ref([]),
      unavailableRepos: ref([]),
      selectedRepoPath,
      selectedRepo: ref(null),
      requestReady: ref(true),
      loading: ref(false),
      error: ref(null),
      refresh: vi.fn(async () => {}),
      selectRepo: vi.fn(() => true),
    }
  },
}))

vi.mock('../../composables/useGitStatus', () => ({
  useGitStatus: () => ({
    loading: ref(false),
    error: ref(null),
    status: ref(hoisted.git.status),
    files: ref(hoisted.git.files),
    stagedFiles: ref(hoisted.git.stagedFiles),
    unstagedFiles: ref(hoisted.git.unstagedFiles),
    stagingSupported: ref(hoisted.git.stagingSupported),
    refresh: vi.fn(async () => {}),
    refreshRemote: vi.fn(async () => {}),
  }),
}))

vi.mock('../../composables/useGitOperations', () => ({
  useGitOperations: () => ({
    operation: ref(null),
    run: async (...args: unknown[]) => {
      hoisted.git.runCalls.push(args)
      return { success: true }
    },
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
vi.mock('../chat/EnvVarsDrawer.vue', () => ({ default: { name: 'EnvVarsDrawer', render() { return null } } }))
vi.mock('../file-browser/FileTree.vue', () => ({ default: { name: 'FileTree', render() { return null } } }))

vi.mock('./GitChangeList.vue', async () => {
  const { h } = await import('vue')
  return {
    default: {
      name: 'GitChangeList',
      props: {
        files: Array,
        stagedFiles: Array,
        stagingSupported: Boolean,
        showStageActions: Boolean,
        showExpand: Boolean,
      },
      emits: ['commit', 'pull', 'push'],
      setup(props: any, { emit }: any) {
        return () => {
          hoisted.git.props = props
          return h('div', { class: 'git-change-list-stub' }, [
            h('button', { class: 'mock-commit', onClick: () => emit('commit') }),
            h('button', { class: 'mock-pull', onClick: () => emit('pull') }),
            h('button', { class: 'mock-push', onClick: () => emit('push') }),
          ])
        }
      },
    },
  }
})

import TaskInspector from './TaskInspector.vue'
import { useSessionStore } from '../../stores/session'

let pinia: Pinia

interface MountGitSetup {
  files?: any[]
  stagedFiles?: any[]
  unstagedFiles?: any[]
  stagingSupported?: boolean
  multiRepoMode?: boolean
  selectedRepoPath?: string | null
}

const STAGED = { path: 'staged.txt', changeType: 'MODIFIED', insertions: 1, deletions: 0, staged: true }
const UNSTAGED_A = { path: 'a.txt', changeType: 'MODIFIED', insertions: 2, deletions: 0, staged: false }
const UNSTAGED_B = { path: 'b.txt', changeType: 'MODIFIED', insertions: 1, deletions: 1, staged: false }

async function mountInspector(setup: MountGitSetup = {}) {
  hoisted.git.files = setup.files ?? []
  hoisted.git.stagedFiles = setup.stagedFiles ?? []
  hoisted.git.unstagedFiles = setup.unstagedFiles ?? setup.files ?? []
  hoisted.git.stagingSupported = setup.stagingSupported ?? false
  hoisted.git.status = { isGit: true, branch: 'main', hasRemote: false }
  hoisted.git.initialMultiRepo = setup.multiRepoMode ?? false
  hoisted.git.initialRepoPath = setup.selectedRepoPath ?? null
  hoisted.git.runCalls = []
  hoisted.git.props = null

  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () => h(TaskInspector as never, {
      title: '检查服务',
      agentId: '1',
      agentName: '氛围编程',
      executionMode: 'LOCAL',
      workspace: '/root/.mao/workspaces/default',
      sessionId: '3001',
      isNewTask: false,
      fileProvider: null,
      gitProvider: {},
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
  const gitTab = [...host.querySelectorAll('.inspector-tab')]
    .find((b) => (b.textContent || '').includes('Git')) as HTMLButtonElement | undefined
  gitTab?.click()
  await nextTick()
  return { host, unmount: () => app.unmount() }
}

const settle = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  document.body.innerHTML = ''
  hoisted.confirm.mockReset()
  pinia = createPinia()
  setActivePinia(pinia)
  useSessionStore().upsertSessionEntity({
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
  })
})

describe('TaskInspector 侧边栏 Git 两分区（只读）', () => {
  it('把 stagedFiles / unstagedFiles / stagingSupported 传给 GitChangeList，不传 showStageActions', async () => {
    const { unmount } = await mountInspector({
      files: [UNSTAGED_A],
      stagedFiles: [STAGED],
      stagingSupported: true,
    })
    const props = hoisted.git.props!
    expect(props.files).toEqual([UNSTAGED_A])
    expect(props.stagedFiles).toEqual([STAGED])
    expect(props.stagingSupported).toBe(true)
    expect(props.showStageActions).toBe(false)
    unmount()
  })

  it('切仓库：清空 staged / unstaged 清单，避免闪出上一仓库的内容', async () => {
    const { unmount } = await mountInspector({
      files: [UNSTAGED_A],
      stagedFiles: [STAGED],
      stagingSupported: true,
      multiRepoMode: true,
      selectedRepoPath: 'repo-a',
    })
    expect(hoisted.git.props!.files.length).toBe(1)
    expect(hoisted.git.props!.stagedFiles.length).toBe(1)

    hoisted.git.repos!.selectedRepoPath.value = 'repo-b'
    await nextTick()
    await nextTick()
    expect(hoisted.git.props!.files).toEqual([])
    expect(hoisted.git.props!.stagedFiles).toEqual([])
    unmount()
  })
})

describe('TaskInspector 侧边栏一步提交 scope', () => {
  it('有暂存且未暂存也有：确认文案说明未暂存不会被提交，scope=staged', async () => {
    hoisted.confirm.mockResolvedValue('confirm')
    const { host, unmount } = await mountInspector({
      files: [UNSTAGED_A, UNSTAGED_B],
      stagedFiles: [STAGED],
      stagingSupported: true,
    })
    ;(host.querySelector('.mock-commit') as HTMLButtonElement).click()
    await settle()
    expect(hoisted.confirm.mock.calls[0][0]).toBe(
      '将提交已暂存的 1 个文件的改动，提交信息由系统自动生成。未暂存的 2 个文件不会被提交。',
    )
    expect(hoisted.git.runCalls[0]).toEqual(['commit', undefined, 'staged'])
    unmount()
  })

  it('只有暂存：确认文案只提已暂存，不追加未暂存后缀，scope=staged', async () => {
    hoisted.confirm.mockResolvedValue('confirm')
    const { host, unmount } = await mountInspector({
      files: [],
      stagedFiles: [STAGED],
      stagingSupported: true,
    })
    ;(host.querySelector('.mock-commit') as HTMLButtonElement).click()
    await settle()
    expect(hoisted.confirm.mock.calls[0][0]).toBe('将提交已暂存的 1 个文件的改动，提交信息由系统自动生成。')
    expect(hoisted.git.runCalls[0]).toEqual(['commit', undefined, 'staged'])
    unmount()
  })

  it('无暂存（新端）：沿用「全部」文案，scope=all', async () => {
    hoisted.confirm.mockResolvedValue('confirm')
    const { host, unmount } = await mountInspector({
      files: [UNSTAGED_A, UNSTAGED_B],
      stagedFiles: [],
      stagingSupported: true,
    })
    ;(host.querySelector('.mock-commit') as HTMLButtonElement).click()
    await settle()
    expect(hoisted.confirm.mock.calls[0][0]).toBe('将提交全部 2 个文件的改动，提交信息由系统自动生成。')
    expect(hoisted.git.runCalls[0]).toEqual(['commit', undefined, 'all'])
    unmount()
  })

  it('降级（stagingSupported=false）：不传 scope（旧全量语义）', async () => {
    hoisted.confirm.mockResolvedValue('confirm')
    const { host, unmount } = await mountInspector({
      files: [UNSTAGED_A],
      stagedFiles: [],
      stagingSupported: false,
    })
    ;(host.querySelector('.mock-commit') as HTMLButtonElement).click()
    await settle()
    expect(hoisted.confirm.mock.calls[0][0]).toBe('将提交全部 1 个文件的改动，提交信息由系统自动生成。')
    expect(hoisted.git.runCalls[0]).toEqual(['commit', undefined, undefined])
    unmount()
  })

  it('取消确认：不发起提交', async () => {
    hoisted.confirm.mockRejectedValue('cancel')
    const { host, unmount } = await mountInspector({
      files: [UNSTAGED_A],
      stagedFiles: [STAGED],
      stagingSupported: true,
    })
    ;(host.querySelector('.mock-commit') as HTMLButtonElement).click()
    await settle()
    expect(hoisted.confirm).toHaveBeenCalledTimes(1)
    expect(hoisted.git.runCalls).toEqual([])
    unmount()
  })

  it('拉取 / 推送：只传 1 个参数（不把 scope 当第三个参数透传）', async () => {
    const { host, unmount } = await mountInspector({ stagingSupported: true })
    ;(host.querySelector('.mock-pull') as HTMLButtonElement).click()
    await settle()
    ;(host.querySelector('.mock-push') as HTMLButtonElement).click()
    await settle()
    expect(hoisted.git.runCalls).toEqual([['pull'], ['push']])
    unmount()
  })
})
