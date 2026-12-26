// @vitest-environment jsdom
// 【2026-12-26 逻辑 BUG 评审回归用例】见 docs/code-review/2026-12-26-verified-logic-bugs.md
// 缺陷已修复，原 it.fails / todo 锚点已转正为普通回归用例。
/**
 * 审计复现（2026-12-26）：任务栏的全局 Esc 回退（document keydown → stepBackWithinPanel）
 * 不区分「弹窗正在消费这次 Esc」。用真实 Element Plus 的 ElMessageBox：按 Esc 取消确认框时，
 * 面板同时回退了一层——多选态被退出（勾选全丢）/ 分组第二层被退出。
 *
 * 对照：点确认框的「取消」按钮（同样是不归档）不会触发面板回退。
 */
import { computed, h, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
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

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useRoute: () => ({ query: {}, path: '/' }),
}))

vi.mock('./composables/useCenterTabs', () => ({ removeSessionTabsFor: vi.fn() }))
vi.mock('./composables/useTaskPanelPrefs', () => ({
  useTaskPanelPrefs: () => ({
    loadPrefs: vi.fn(async () => {}),
    groupAliases: ref({}),
    groupAvatars: ref({}),
    foldedGroups: computed(() => new Set<string>()),
    isGroupFolded: () => false,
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
const putSpy = vi.spyOn(api, 'put')

const row = (id: string, phase = 'IDLE'): Session => ({
  id, agentId: '1', agentName: 'a', title: `t${id}`, summary: `t${id}`,
  executionMode: 'CLOUD', workspace: null, status: 'ACTIVE', phase,
  createdAt: '2026-08-01T00:00:00', updatedAt: '2026-08-01T00:00:00',
  running: phase === 'RUNNING',
} as unknown as Session)

async function tick(ms = 0) {
  await new Promise(r => setTimeout(r, ms))
}

const q = (host: HTMLElement, sel: string) => host.querySelector(sel) as HTMLElement | null
const rowEl = (host: HTMLElement, id: string) => host.querySelector(`[data-session-id="${id}"]`) as HTMLElement
const menuItem = (text: string) =>
  Array.from(document.querySelectorAll('.task-context-menu .context-menu-item'))
    .find(el => el.textContent?.trim() === text) as HTMLElement | undefined
const isDetail = (host: HTMLElement) => q(host, '.sidebar-track')!.classList.contains('is-detail')
const messageBox = () => document.querySelector('.el-message-box') as HTMLElement | null

/** 真实按键：等 Element Plus 把焦点移入确认框后再按 Esc，keydown 冒泡到 document */
async function pressEscape() {
  await vi.waitFor(() => {
    expect(document.activeElement?.closest('.el-message-box')).toBeTruthy()
  }, { timeout: 1000 })
  const target = (document.activeElement instanceof HTMLElement ? document.activeElement : document.body)
  target.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true,
  }))
  await vi.waitFor(() => expect(messageBox()).toBeNull(), { timeout: 1000 })
}

async function boot(
  listMode: 'standard' | 'focus' | 'folded' | 'favorite' = 'standard',
  phase: 'IDLE' | 'RUNNING' = 'RUNNING',
) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const session = row('1', phase)
  getSpy.mockImplementation(async (url: string) => {
    if (url === '/sessions/groups') {
      return {
        data: {
          groups: [{
            key: cloudGroupKey(session), label: '临时工作区', sessions: [session],
            total: 1, hasMore: false,
          }],
        },
      } as any
    }
    return { data: [] } as any
  })
  const store = useSessionStore()
  await store.fetchSessions()

  const listModeRef = ref<'standard' | 'focus' | 'folded' | 'favorite'>(listMode)
  const onListMode = vi.fn()
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () => h(TaskIndexPanel as any, {
      collapsed: false,
      listMode: listModeRef.value,
      onToggle: () => {},
      onNewTask: () => {},
      'onUpdate:listMode': (mode: 'standard' | 'focus' | 'folded' | 'favorite') => { listModeRef.value = mode; onListMode(mode) },
      onNewTaskFromGroup: () => {},
    } as any),
  })
  app.use(pinia)
  app.use(ElementPlus)
  app.config.warnHandler = () => {}
  app.mount(host)
  await tick()
  // 进入分组第二层
  ;(q(host, '.pane-groups .group-header') as HTMLElement).click()
  await tick()
  return { host, app, store, listModeRef, onListMode }
}

beforeEach(() => {
  document.body.innerHTML = ''
  getSpy.mockReset()
  putSpy.mockReset()
  putSpy.mockResolvedValue({ data: null } as any)
})

describe('TaskIndexPanel 全局 Esc 回退与确认框的 Esc 冲突', () => {
  it('对照：点确认框「取消」按钮——不归档，且仍停留在分组第二层', async () => {
    const { host, app } = await boot()
    try {
      expect(isDetail(host)).toBe(true)
      rowEl(host, '1').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await tick()
      menuItem('归档')!.click()
      await tick(20)
      expect(messageBox()).toBeTruthy()

      ;(document.querySelector('.el-message-box__btns .el-button:not(.el-button--primary)') as HTMLElement).click()
      await vi.waitFor(() => expect(messageBox()).toBeNull(), { timeout: 1000 })
      expect(putSpy).not.toHaveBeenCalled()
      // 取消确认不应改变面板层级
      expect(isDetail(host)).toBe(true)
    } finally {
      app.unmount()
    }
  })

  it('按 Esc 取消「归档确认」时，面板同时退出了分组第二层', async () => {
    const { host, app } = await boot()
    try {
      expect(isDetail(host)).toBe(true)
      rowEl(host, '1').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await tick()
      menuItem('归档')!.click()
      await tick(20)
      expect(messageBox()).toBeTruthy()

      await pressEscape()
      // 确认框被 Element Plus 关掉（这次 Esc 已被弹窗消费）
      expect(messageBox()).toBeNull()
      expect(putSpy).not.toHaveBeenCalled()
      // 同一次 Esc 不应再被任务栏消费：仍应停留在分组第二层
      expect(isDetail(host)).toBe(true)
    } finally {
      app.unmount()
    }
  })

  it('按 Esc 取消「批量归档」确认框时，多选态被一并退出（勾选全丢）', async () => {
    // 运行中的任务不可勾选：多选用例用空闲任务
    const { host, app } = await boot('standard', 'IDLE')
    try {
      rowEl(host, '1').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await tick()
      menuItem('多选归档')!.click()
      await tick()
      rowEl(host, '1').click()
      await tick()
      expect(q(host, '.select-count')!.textContent).toContain('已选 1')

      ;(q(host, '.select-archive-btn') as HTMLElement).click()
      await tick(20)
      expect(messageBox()).toBeTruthy()

      await pressEscape()
      expect(messageBox()).toBeNull()
      expect(putSpy).not.toHaveBeenCalled()
      // 取消确认框：选择态与勾选应保留（与点「取消」按钮一致）
      expect(q(host, '.select-action-bar')).not.toBeNull()
      expect(q(host, '.select-count')!.textContent).toContain('已选 1')
    } finally {
      app.unmount()
    }
  })

  it('对照：点「取消」按钮关闭批量归档确认框——多选态保留', async () => {
    const { host, app } = await boot('standard', 'IDLE')
    try {
      rowEl(host, '1').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await tick()
      menuItem('多选归档')!.click()
      await tick()
      rowEl(host, '1').click()
      await tick()
      ;(q(host, '.select-archive-btn') as HTMLElement).click()
      await tick(20)
      expect(messageBox()).toBeTruthy()

      ;(document.querySelector('.el-message-box__btns .el-button:not(.el-button--primary)') as HTMLElement).click()
      await vi.waitFor(() => expect(messageBox()).toBeNull(), { timeout: 1000 })
      expect(q(host, '.select-action-bar')).not.toBeNull()
      expect(q(host, '.select-count')!.textContent).toContain('已选 1')
    } finally {
      app.unmount()
    }
  })
})
