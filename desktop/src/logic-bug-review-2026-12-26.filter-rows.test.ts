// @vitest-environment jsdom
// 【2026-12-26 逻辑 BUG 评审回归用例】见 docs/code-review/2026-12-26-verified-logic-bugs.md
// 缺陷已修复，原 it.fails / todo 锚点已转正为普通回归用例。
/**
 * 审计复现（2026-12-26）：列表过滤命中、但只存在于过滤旁路表（filterEntities）的会话，
 * 右键「归档」/「编辑标题」与行内归档确认都静默无效。
 *
 * 用真实 session store（不 mock 实体表）：ensureFilterEntities 只把这类会话写进旁路表，
 * 而 TaskIndexPanel.doArchive / menuEditTitle 只读主实体表 getSessionEntity。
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

const { filterSessionsSpy } = vi.hoisted(() => ({
  filterSessionsSpy: vi.fn(async (_keyword: string, _options?: unknown): Promise<any> => ({
    items: [], matches: {}, partial: false, scannedSessions: 0,
  })),
}))
vi.mock('./api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api')>()
  return {
    ...actual,
    filterSessions: filterSessionsSpy,
    fetchSessionSearchLimits: async () => ({ maxDays: 90, scanSessions: 500 }),
  }
})

const messageError = vi.fn()
vi.mock('element-plus', () => ({
  ElMessage: {
    success: vi.fn(), warning: vi.fn(), info: vi.fn(),
    error: (...a: unknown[]) => messageError(...a),
  },
  ElMessageBox: { confirm: vi.fn(() => new Promise<void>(() => {})) },
}))

const routerPush = vi.fn()
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: routerPush }),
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

// axios 实例方法全部打桩：不触真实网络
const getSpy = vi.spyOn(api, 'get')
const putSpy = vi.spyOn(api, 'put')
const patchSpy = vi.spyOn(api, 'patch')

const row = (id: string, extra: Record<string, unknown> = {}): Session => ({
  id, agentId: '1', agentName: 'a', title: `t${id}`, summary: `t${id}`,
  executionMode: 'CLOUD', workspace: null, status: 'ACTIVE', phase: 'IDLE',
  createdAt: '2026-08-01T00:00:00', updatedAt: '2026-08-01T00:00:00', running: false,
  ...extra,
} as unknown as Session)

async function tick(ms = 0) {
  await new Promise(r => setTimeout(r, ms))
}

const q = (host: HTMLElement, sel: string) => host.querySelector(sel) as HTMLElement | null
const rowEl = (host: HTMLElement, id: string) => host.querySelector(`[data-session-id="${id}"]`) as HTMLElement
const menuItem = (text: string) =>
  Array.from(document.querySelectorAll('.task-context-menu .context-menu-item'))
    .find(el => el.textContent?.trim() === text) as HTMLElement | undefined

/** 与 bootStore 共用同一个 pinia：组件内 useSessionStore() 与用例拿到的是同一份真实 store */
function mountPanel(pinia: ReturnType<typeof createPinia>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () => h(TaskIndexPanel as any, {
      collapsed: false,
      listMode: 'standard',
      onToggle: () => {},
      onNewTask: () => {},
      'onUpdate:listMode': () => {},
      onNewTaskFromGroup: () => {},
    } as any),
  })
  app.use(pinia)
  app.mount(host)
  return { host, app }
}

/** 真实 store：第一层用 /sessions/groups 建标准投影，其余 GET 一律空成功 */
async function bootStore() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const inGroup = row('1')
  getSpy.mockImplementation(async (url: string) => {
    if (url === '/sessions/groups') {
      return {
        data: {
          groups: [{
            key: cloudGroupKey(inGroup), label: '临时工作区', sessions: [inGroup],
            total: 1, hasMore: false,
          }],
        },
      } as any
    }
    return { data: [] } as any
  })
  const store = useSessionStore()
  await store.fetchSessions()
  return { store, pinia }
}

beforeEach(() => {
  document.body.innerHTML = ''
  getSpy.mockReset()
  getSpy.mockResolvedValue({ data: [] } as any)
  putSpy.mockReset()
  putSpy.mockResolvedValue({ data: null } as any)
  patchSpy.mockReset()
  patchSpy.mockResolvedValue({ data: null } as any)
  filterSessionsSpy.mockReset()
  routerPush.mockClear()
})

/** 进入分组第二层并搜出 hit；返回结果区里 hit 那一行 */
async function searchInGroup(host: HTMLElement, hit: Session, keyword = 'needle') {
  ;(q(host, '.pane-groups .group-header') as HTMLElement).click()
  await tick()
  filterSessionsSpy.mockResolvedValue({
    items: [hit], matches: { [String(hit.id)]: { titleHit: true } }, partial: false, scannedSessions: 1,
  })
  const input = q(host, '.pane-detail .list-search-input') as HTMLInputElement
  expect(input).toBeTruthy()
  input.value = keyword
  input.dispatchEvent(new Event('input'))
  await tick(350)
  return rowEl(host, String(hit.id))
}

describe('TaskIndexPanel 过滤结果行（仅旁路表实体）的归档与改名', () => {
  it('对照：命中会话在主实体表时，右键「归档」发起 PUT /sessions/:id/archive', async () => {
    const { pinia } = await bootStore()
    const { host, app } = mountPanel(pinia)
    await tick()
    try {
      const hitRow = await searchInGroup(host, row('1'))
      expect(hitRow).toBeTruthy()

      hitRow!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await tick()
      expect(menuItem('归档')).toBeTruthy()
      menuItem('归档')!.click()
      await tick(10)

      expect(putSpy).toHaveBeenCalledWith('/sessions/1/archive')
    } finally {
      app.unmount()
    }
  })

  it('命中会话只在过滤旁路表（预览窗口之外）时，右键「归档」静默无效', async () => {
    const { store, pinia } = await bootStore()
    const { host, app } = mountPanel(pinia)
    await tick()
    try {
      // 该工作区第 2 个会话：不在分组预览窗口里，只经 ensureFilterEntities 进旁路表（真实 store 行为）
      const outside = row('77', { title: 'needle 之外的旧会话', summary: 'needle' })
      const hitRow = await searchInGroup(host, outside)
      expect(hitRow).toBeTruthy()
      expect(store.getSessionEntity('77')).toBeUndefined()
      expect(store.findFilterEntity('77')?.title).toBe('needle 之外的旧会话')

      hitRow!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await tick()
      expect(menuItem('归档')).toBeTruthy()
      menuItem('归档')!.click()
      await tick(10)

      // 菜单给出了「归档」，点击后必须发起归档请求；实际 doArchive 取不到主表实体直接 return
      expect(putSpy).toHaveBeenCalledWith('/sessions/77/archive')
    } finally {
      app.unmount()
    }
  })

  it('同一类行右键「编辑标题」静默无效（对照组：主表会话能进入编辑态）', async () => {
    const { store, pinia } = await bootStore()
    const { host, app } = mountPanel(pinia)
    await tick()
    try {
      const outside = row('77', { title: 'needle 之外的旧会话', summary: 'needle' })
      await searchInGroup(host, outside)
      expect(store.getSessionEntity('77')).toBeUndefined()
      expect(store.findFilterEntity('77')?.title).toBe('needle 之外的旧会话')

      rowEl(host, '77')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await tick()
      expect(menuItem('编辑标题')).toBeTruthy()
      menuItem('编辑标题')!.click()
      await tick()

      // 行内标题输入框应出现（editingSessionId 被置为该会话）
      expect(rowEl(host, '77')!.querySelector('.session-title-input')).toBeTruthy()
    } finally {
      app.unmount()
    }
  })

  it('同一类行的行内「归档 → 确认归档」也静默无效', async () => {
    const { pinia } = await bootStore()
    const { host, app } = mountPanel(pinia)
    await tick()
    try {
      const outside = row('77', { title: 'needle 之外的旧会话', summary: 'needle' })
      await searchInGroup(host, outside)

      const archiveBtn = rowEl(host, '77')!.querySelector('.action-archive') as HTMLElement | null
      expect(archiveBtn).toBeTruthy()
      archiveBtn!.click()
      await tick()
      const confirmBtn = rowEl(host, '77')!.querySelector('.action-confirm') as HTMLElement | null
      expect(confirmBtn).toBeTruthy()
      expect(confirmBtn!.getAttribute('title')).toBe('确认归档')
      confirmBtn!.click()
      await tick(10)

      expect(putSpy).toHaveBeenCalledWith('/sessions/77/archive')
    } finally {
      app.unmount()
    }
  })
})
