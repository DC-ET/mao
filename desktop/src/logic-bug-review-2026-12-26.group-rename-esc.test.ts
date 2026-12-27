// @vitest-environment jsdom
// 【2026-12-26 逻辑 BUG 评审回归用例】见 docs/code-review/2026-12-26-verified-logic-bugs.md
// 缺陷已修复，原 it.fails / todo 锚点已转正为普通回归用例。
/**
 * 审计复现（2026-12-26）：折叠页第一层右键分组「重命名」，在输入框里按 Esc 取消重命名时，
 * 这一下 Esc 同时被任务栏的全局回退消费（document keydown → stepBackWithinPanel → folded 分支），
 * 整个折叠页被退出回到标准工作区列表。
 *
 * 根因：onGroupRenameKeydown 的 Esc 分支没有 stopPropagation；会话标题重命名 onEditKeydown 的 Esc
 * 明确 stopPropagation（注释「重命名输入的 Esc 不冒泡成全局回退」），两条重命名入口口径不一致。
 */
import { computed, h, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it, vi, beforeEach } from 'vitest'

let mockPanelWidth = 280

vi.hoisted(() => {
  if (typeof window !== 'undefined' && !window.matchMedia) {
    ;(window as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  }
  if (typeof globalThis !== 'undefined' && !(globalThis as any).ResizeObserver) {
    ;(globalThis as any).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  }
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get() { return mockPanelWidth },
    set() {},
  })
})

vi.mock('./components/task/TaskFocusList.vue', () => ({ default: { name: 'TaskFocusList', render() { return null } } }))
vi.mock('./components/task/ShareDialog.vue', () => ({ default: { name: 'ShareDialog', render() { return null } } }))

vi.mock('./api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api')>()
  return {
    ...actual,
    filterSessions: async () => ({ items: [], matches: {}, partial: false, scannedSessions: 0 }),
    fetchSessionSearchLimits: async () => ({ maxDays: 90, scanSessions: 500 }),
  }
})

vi.mock('element-plus', () => ({
  ElMessage: { success: vi.fn(), warning: vi.fn(), info: vi.fn(), error: vi.fn() },
  ElMessageBox: { confirm: vi.fn(() => new Promise<void>(() => {})) },
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useRoute: () => ({ query: {}, path: '/' }),
}))

/** 折叠集合：用例直接改写（模拟「已折叠的工作区」偏好） */
const foldedKeys = ref(new Set<string>())

vi.mock('./composables/useCenterTabs', () => ({ removeSessionTabsFor: vi.fn() }))
vi.mock('./composables/useTaskPanelPrefs', () => ({
  useTaskPanelPrefs: () => ({
    loadPrefs: vi.fn(async () => {}),
    groupAliases: ref({}),
    groupAvatars: ref({}),
    foldedGroups: computed(() => foldedKeys.value),
    isGroupFolded: (key: string) => foldedKeys.value.has(key),
    foldGroup: vi.fn(),
    unfoldGroup: vi.fn(),
    renameGroup: vi.fn(),
    resetGroupAlias: vi.fn(),
    setGroupAvatar: vi.fn(),
  }),
}))
vi.mock('./utils/sessionShare', () => ({ downloadSessionJsonl: vi.fn() }))
vi.mock('./utils/imageUpload', () => ({ uploadImages: vi.fn(async () => ['/uploads/avatar-a.png']) }))

import { createApp } from 'vue'
import TaskIndexPanel from './components/task/TaskIndexPanel.vue'
import { api } from './api'
import { useSessionStore, type Session } from './stores/session'
import { cloudGroupKey } from './utils/cloud-project'

const getSpy = vi.spyOn(api, 'get')

const row = (id: string): Session => ({
  id, agentId: '1', agentName: 'a', title: `t${id}`, summary: `t${id}`,
  executionMode: 'CLOUD', workspace: '/opt/mao-data/workspace/1/projects/pa', status: 'ACTIVE', phase: 'IDLE',
  createdAt: '2026-08-01T00:00:00', updatedAt: '2026-08-01T00:00:00', running: false,
} as unknown as Session)

async function tick(ms = 0) {
  await new Promise(r => setTimeout(r, ms))
}

const q = (host: HTMLElement, sel: string) => host.querySelector(sel) as HTMLElement | null
const menuItem = (text: string) =>
  Array.from(document.querySelectorAll('.task-context-menu .context-menu-item'))
    .find(el => el.textContent?.trim() === text) as HTMLElement | undefined

type ListMode = 'standard' | 'focus' | 'folded' | 'favorite'

async function boot(listMode: ListMode, folded: boolean) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const session = row('1')
  const key = cloudGroupKey(session)
  getSpy.mockResolvedValue({
    data: { groups: [{ key, label: 'pa', sessions: [session], total: 1, hasMore: false }] },
  } as any)
  const store = useSessionStore()
  await store.fetchSessions()
  foldedKeys.value = new Set(folded ? [key] : [])

  const listModeRef = ref<ListMode>(listMode)
  const onListMode = vi.fn()
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () => h(TaskIndexPanel as any, {
      collapsed: false,
      listMode: listModeRef.value,
      onToggle: () => {},
      onNewTask: () => {},
      'onUpdate:listMode': (mode: ListMode) => { listModeRef.value = mode; onListMode(mode) },
      onNewTaskFromGroup: () => {},
    } as any),
  })
  app.use(pinia)
  app.mount(host)
  await tick()
  return { host, app, listModeRef, onListMode }
}

/** 右键第一层分组头 → 「重命名」→ 在重命名输入框里按 Esc（真实按键：keydown 从输入框冒泡到 document） */
async function renameThenEscape(host: HTMLElement) {
  ;(q(host, '.pane-groups .group-header') as HTMLElement).dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
  )
  await tick()
  expect(menuItem('重命名')).toBeTruthy()
  menuItem('重命名')!.click()
  await tick()
  const input = q(host, '.group-rename-input') as HTMLInputElement | null
  expect(input).toBeTruthy()
  input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  await tick()
  // 重命名已取消：输入框收起
  expect(q(host, '.group-rename-input')).toBeNull()
}

beforeEach(() => {
  document.body.innerHTML = ''
  getSpy.mockReset()
  foldedKeys.value = new Set()
})

describe('TaskIndexPanel 分组重命名输入框的 Esc', () => {
  it('对照：标准工作区列表里 Esc 取消重命名，不改变列表模式', async () => {
    // 对照组：标准列表里该分组未折叠，第一层直接右键分组头重命名
    const { host, app, onListMode } = await boot('standard', false)
    try {
      await renameThenEscape(host)
      expect(onListMode).not.toHaveBeenCalled()
    } finally {
      app.unmount()
    }
  })

  it('折叠页里 Esc 取消重命名，同时退出了折叠页', async () => {
    const { host, app, listModeRef, onListMode } = await boot('folded', true)
    try {
      expect(q(host, '.pane-title')!.textContent).toBe('折叠区')
      await renameThenEscape(host)

      // 这一下 Esc 的语义只是「取消重命名」，不应再被全局回退消费成「离开折叠页」
      expect(onListMode).not.toHaveBeenCalled()
      expect(listModeRef.value).toBe('folded')
      expect(q(host, '.pane-title')!.textContent).toBe('折叠区')
    } finally {
      app.unmount()
    }
  })
})
