// TaskIndexPanel 多选 / 右键菜单交互（jsdom 真实挂载 + mock 子组件与 store）。
// TaskSessionGroupList / TaskContextMenu 用真实组件：行点击、复选框禁用、右键菜单
// 禁用态与删除路径都走真实渲染，只把重子组件（聚焦列表 / 归档区 / 分享弹窗）与
// element-plus 消息组件 mock 掉。
// @vitest-environment jsdom
import { computed, h, reactive, ref } from 'vue'
import { createPinia } from 'pinia'
import { describe, expect, it, vi, beforeEach } from 'vitest'

/** 面板有效宽度（px）：宽度相关用例按需改写，afterEach 复位 */
let mockPanelWidth = 280

const { setGroupAvatarSpy, foldedGroupsRef, foldGroupSpy, unfoldGroupSpy } = vi.hoisted(() => ({
  // 分组头像回写（prefs）需要跨用例断言：用稳定句柄，useTaskPanelPrefs 工厂里转发
  setGroupAvatarSpy: vi.fn(),
  // 折叠集合：测试用例直接改写这个 ref（模拟已折叠的组），fold/unfold 动作用 spy 断言
  foldedGroupsRef: { current: new Set<string>() },
  foldGroupSpy: vi.fn(),
  unfoldGroupSpy: vi.fn(),
}))

vi.hoisted(() => {
  if (typeof window !== 'undefined' && !window.matchMedia) {
    ;(window as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  }
  // 拖拽改变面板宽度走 ResizeObserver：保留回调句柄，宽度用例可手动触发一次
  if (typeof globalThis !== 'undefined' && !(globalThis as any).__resizeCallbacks) {
    ;(globalThis as any).__resizeCallbacks = []
  }
  if (typeof globalThis !== 'undefined' && !(globalThis as any).ResizeObserver) {
    ;(globalThis as any).ResizeObserver = class {
      constructor(cb: () => void) {
        ;(globalThis as any).__resizeCallbacks.push(cb)
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  }
  // jsdom 的 offsetWidth 恒为 0：面板 onMounted 会据此把有效宽度刷成 0，
  // showItemActions（>=200px）随之变假，行内删除确认按钮整块不渲染。
  // 统一补到桌面常见宽度，让「宽面板」分支可测；宽度用例再按需改写该值。
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get() { return mockPanelWidth },
    set() {},
  })
})

// ---- mock 重子组件（局部 import 优先于全局注册，必须 mock 模块）----
vi.mock('./TaskFocusList.vue', () => ({ default: { name: 'TaskFocusList', render() { return null } } }))
vi.mock('./ShareDialog.vue', () => ({ default: { name: 'ShareDialog', render() { return null } } }))

// ---- 列表过滤：api 只替换两个搜索接口（stores/session/listFilter 的依赖），其余保持真实 ----
const { filterSessionsSpy } = vi.hoisted(() => ({
  filterSessionsSpy: vi.fn(async (_keyword: string, _options?: unknown): Promise<any> => ({
    items: [], matches: {}, partial: false, scannedSessions: 0,
  })),
}))
vi.mock('../../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api')>()
  return {
    ...actual,
    filterSessions: filterSessionsSpy,
    fetchSessionSearchLimits: async () => ({ maxDays: 90, scanSessions: 500 }),
  }
})

// ---- mock element-plus（消息组件；TaskContextMenu 用真实组件，不 mock）----
const messageSuccess = vi.fn()
const messageWarning = vi.fn()
const messageInfo = vi.fn()
const messageError = vi.fn()
const messageBoxConfirm = vi.fn((_message: string) => new Promise<void>(() => {}))
vi.mock('element-plus', () => ({
  ElMessage: {
    success: (...a: unknown[]) => messageSuccess(...a),
    warning: (...a: unknown[]) => messageWarning(...a),
    info: (...a: unknown[]) => messageInfo(...a),
    error: (...a: unknown[]) => messageError(...a),
  },
  ElMessageBox: { confirm: (message: string) => messageBoxConfirm(message) },
}))

// ---- mock router ----
const routerPush = vi.fn()
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: routerPush }),
  useRoute: () => ({ query: {}, path: '/' }),
}))

// ---- mock store（reactive 包装让 ref 属性在组件内自动解包）----
const store = reactive({
  loading: false,
  focusLoading: false,
  archivedLoading: false,
  archivedLoaded: false,
  activeSessionId: null as string | null,
  sessions: [] as any[],
  focusedSessions: [] as any[],
  favoriteSessions: [] as any[],
  favoritesLoading: false,
  favoritesLoaded: false,
  fetchFavoriteSessions: vi.fn(async () => {}),
  setSessionFavorite: vi.fn(async () => true),
  markAsRead: vi.fn(async () => {}),
  archivedSessions: [] as any[],
  archivedGroupMeta: new Map(),
  fetchSessions: vi.fn(async () => {}),
  fetchFocusSessions: vi.fn(async () => {}),
  loadMoreFocusDone: vi.fn(async () => false),
  focusDoneIds: [] as string[],
  focusDoneTotal: 0,
  focusDoneHasMore: false,
  focusDoneLoading: false,
  fetchArchivedSessions: vi.fn(async () => {}),
  loadMoreInGroup: vi.fn(async () => true),
  getGroupMeta: vi.fn(() => undefined),
  isGroupLoadingMore: vi.fn(() => false),
  // 与真实 store 同口径：实体即列表投影背后的行（tree* 聚合字段经实体读取）
  getSessionDispatch: vi.fn(),
  /** 列表过滤补进旁路表、但不在标准投影里的会话（真实 store 落在 filterEntities，不进 sessionEntities） */
  filterEntities: new Map<string, any>(),
  getSessionEntity: vi.fn((id: string) =>
    store.sessions.find((s: any) => String(s.id) === String(id))
    ?? store.favoriteSessions.find((s: any) => String(s.id) === String(id))
  ),
  getSharedWorkspaceRole: vi.fn(() => 'ADMIN'),
  findFilterEntity: vi.fn((id: string) => store.filterEntities.get(String(id))),
  updateSessionTreeSignals: vi.fn(),
  updateSessionAvatar: vi.fn(async () => {}),
  isArchiving: vi.fn(() => false),
  isDeleting: vi.fn(() => false),
  // 与真实 store 同口径：删除成功后从标准投影移除（sessions computed 随之缩短）
  deleteSession: vi.fn(async (id: string) => {
    store.sessions = store.sessions.filter((s: any) => String(s.id) !== String(id))
    return true
  }),
  archiveSession: vi.fn(async () => {}),
  archiveSessions: vi.fn(async (_ids: string[]) => ({ archived: 0, skipped: 0 })),
  unarchiveSession: vi.fn(async () => {}),
  sessionPendingApprovals: new Map(),
  sessionPendingQuestions: new Map(),
  // 与真实 store 同口径：按父会话 id 取边路任务（组内排序「任务树活跃」判定用）
  getSideTasks: vi.fn((_id: string): any[] => []),
  findSideTaskRootKey: vi.fn(() => null),
  fetchSession: vi.fn(async () => null),
  ensureSessionInStandardProjection: vi.fn(),
  activeCompactionEvents: [] as any[],
  activeExecutionError: null,
  activeStreaming: false,
  activeThinking: false,
  activeSession: null,
  myDevices: { localDevices: [] as any[], onlineClients: [] as any[] },
  reset: vi.fn(),
})
vi.mock('../../stores/session', () => ({
  useSessionStore: () => store,
  ACTIVE_PHASES: new Set(['RUNNING', 'RESUMING', 'WAITING_APPROVAL', 'CANCELLING']),
}))

vi.mock('../../composables/useCenterTabs', () => ({ removeSessionTabsFor: vi.fn() }))
vi.mock('../../composables/useTaskPanelPrefs', () => ({
  useTaskPanelPrefs: () => ({
    loadPrefs: vi.fn(async () => {}),
    groupAliases: ref({}),
    groupAvatars: ref({}),
    foldedGroups: computed(() => foldedGroupsRef.current),
    isGroupFolded: (key: string) => foldedGroupsRef.current.has(key),
    foldGroup: (...args: unknown[]) => foldGroupSpy(...args),
    unfoldGroup: (...args: unknown[]) => unfoldGroupSpy(...args),
    renameGroup: vi.fn(),
    resetGroupAlias: vi.fn(),
    setGroupAvatar: (...args: unknown[]) => setGroupAvatarSpy(...args),
  }),
}))
vi.mock('../../utils/sessionShare', () => ({ downloadSessionJsonl: vi.fn() }))
vi.mock('../../utils/imageUpload', () => ({ uploadImages: vi.fn(async () => ['/uploads/avatar-a.png']) }))

import { createApp } from 'vue'
import TaskIndexPanel from './TaskIndexPanel.vue'
import { api } from '../../api'
import { uploadImages } from '../../utils/imageUpload'
import { rememberSharedWorkspaceAvatar, resetSharedWorkspaceAvatars } from '../../utils/sharedWorkspaceAvatars'
import { resetSharedWorkspaceNames } from '../../utils/sharedWorkspaceNames'
import { createSessionListFilterModule } from '../../stores/session/listFilter'

const filterSessionsMock = filterSessionsSpy

/** 过滤结果补行的口径：主实体表与旁路表都没有才补（与真实 ensureFilterEntities 一致） */
function findEntity(id: string) {
  return store.sessions.find((s: any) => String(s.id) === String(id))
    ?? store.favoriteSessions.find((s: any) => String(s.id) === String(id))
    ?? store.filterEntities.get(String(id))
}

// 列表过滤域用真实模块（防抖 / 竞态 / 状态机都在被测范围），只有网络层是 mock；
// 字段名与真实 store 一致（stores/session.ts 的导出）
const listFilter = createSessionListFilterModule({
  ensureFilterEntities: (list) => {
    for (const session of list) {
      if (findEntity(String(session.id)) == null) store.filterEntities.set(String(session.id), session)
    }
  },
})
Object.assign(store, {
  listFilterKeyword: listFilter.keyword,
  listFilterStatus: listFilter.status,
  listFilterIds: listFilter.ids,
  listFilterMatches: listFilter.matches,
  listFilterPartial: listFilter.partial,
  listFilterScannedSessions: listFilter.scannedSessions,
  listFilterActive: listFilter.active,
  setListFilterKeyword: listFilter.setKeyword,
  runListFilterNow: listFilter.runNow,
  clearListFilter: listFilter.clear,
})

function mountPanel(
  listMode: 'standard' | 'focus' | 'folded' | 'favorite' = 'standard',
  handlers: Record<string, (...args: any[]) => void> = {},
) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () => h(TaskIndexPanel as any, {
      collapsed: false,
      listMode,
      onToggle: () => {},
      onNewTask: () => {},
      'onUpdate:listMode': () => {},
      onNewTaskFromGroup: () => {},
      ...handlers,
    } as any),
  })
  app.use(createPinia())
  app.mount(host)
  return { host, app }
}

function q(host: HTMLElement, sel: string) { return host.querySelector(sel) as HTMLElement | null }
function qa(host: HTMLElement, sel: string) { return Array.from(host.querySelectorAll(sel)) as HTMLElement[] }

/** 等待防抖（300ms）与微任务 */
async function tick(ms = 0) {
  await new Promise(r => setTimeout(r, ms))
}

const row = (id: string, phase = 'IDLE') => ({
  id, agentId: '1', agentName: 'a', title: `t${id}`, summary: `t${id}`,
  executionMode: 'CLOUD', workspace: null, status: 'ACTIVE', phase,
  createdAt: '2026-08-01T00:00:00', updatedAt: '2026-08-01T00:00:00', running: false,
})
const rowEl = (host: HTMLElement, id: string) => host.querySelector(`[data-session-id="${id}"]`) as HTMLElement
async function openGroup(host: HTMLElement) {
  ;(q(host, '.pane-groups .group-header') as HTMLElement).click()
  await tick()
}
/** 右键菜单 Teleport 到 body，不在 host 内 */
const menuItem = (text: string) =>
  Array.from(document.querySelectorAll('.task-context-menu .context-menu-item'))
    .find(el => el.textContent?.trim() === text) as HTMLElement | undefined

/** 从会话右键菜单进入多选归档（头部对勾入口已移除） */
async function enterSelectViaMenu(host: HTMLElement, sessionId?: string) {
  if (!q(host, '.sidebar-track')!.classList.contains('is-detail')) await openGroup(host)
  const row = sessionId
    ? rowEl(host, sessionId)
    : (qa(host, '.pane-detail .session-item')[0] as HTMLElement | undefined)
  if (!row) throw new Error('没有可右键的会话行')
  row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
  await tick()
  const item = menuItem('多选归档')
  if (!item) throw new Error('右键菜单没有「多选归档」')
  item.click()
  await tick()
}

beforeEach(() => {
  document.body.innerHTML = ''
  mockPanelWidth = 280
  store.sessions = []
  store.myDevices = { localDevices: [], onlineClients: [] }
  store.activeSessionId = null
  foldedGroupsRef.current = new Set<string>()
  foldGroupSpy.mockClear()
  unfoldGroupSpy.mockClear()
  store.fetchSessions.mockClear()
  store.fetchFocusSessions.mockClear()
  store.archivedSessions = []
  store.archivedLoaded = false
  store.archivedLoading = false
  store.archivedGroupMeta = new Map()
  store.fetchArchivedSessions.mockClear()
  store.fetchArchivedSessions.mockImplementation(async () => {})
  store.favoriteSessions = []
  store.favoritesLoading = false
  store.favoritesLoaded = false
  store.fetchFavoriteSessions.mockClear()
  store.setSessionFavorite.mockClear()
  store.setSessionFavorite.mockImplementation(async () => true)
  store.markAsRead.mockClear()
  store.markAsRead.mockImplementation(async () => {})
  store.deleteSession.mockClear()
  store.deleteSession.mockImplementation(async (id: string) => {
    store.sessions = store.sessions.filter((s: any) => String(s.id) !== String(id))
    return true
  })
  store.archiveSessions.mockClear()
  store.archiveSessions.mockImplementation(async () => ({ archived: 0, skipped: 0 }))
  messageSuccess.mockClear()
  messageWarning.mockClear()
  messageInfo.mockClear()
  messageError.mockClear()
  // 默认 confirm 永不 resolve（= 用户未确认）；需要「已确认」的用例用 mockImplementationOnce 覆盖
  messageBoxConfirm.mockReset()
  messageBoxConfirm.mockImplementation(() => new Promise<void>(() => {}))
  routerPush.mockClear()
  setGroupAvatarSpy.mockClear()
  store.updateSessionAvatar.mockClear()
  vi.mocked(uploadImages).mockClear()
  // 列表过滤：每个用例从「无关键词、无结果」起步，网络层回到「空结果」
  listFilter.clear()
  store.filterEntities = new Map()
  store.getSessionEntity.mockImplementation(findEntity)
  filterSessionsMock.mockReset()
  filterSessionsMock.mockImplementation(async () => ({ items: [], matches: {}, partial: false, scannedSessions: 0 }))
  // 共享工作区：默认管理员视角；名称 / 头像共享表每个用例从空起步
  store.getSharedWorkspaceRole.mockReturnValue('ADMIN')
  resetSharedWorkspaceNames()
  resetSharedWorkspaceAvatars()
})

describe('TaskIndexPanel 多选批量归档交互', () => {
  it('进入选择态渲染列表上方的操作条；Esc 退出', async () => {
    store.sessions = [row('1')]
    const { host, app } = mountPanel()
    await tick()
    expect(q(host, '.select-action-bar')).toBeNull()
    expect(q(host, '.select-toggle-btn')).toBeNull()
    await enterSelectViaMenu(host, '1')
    expect(q(host, '.select-action-bar')).toBeTruthy()
    expect(q(host, '.select-count')!.textContent).toContain('已选 0')

    // 操作条必须在滚动列表之前：长列表勾选后不必滚到底部才能归档
    const bar = q(host, '.select-action-bar')!
    const content = q(host, '.pane-detail .panel-content')!
    expect(bar.compareDocumentPosition(content) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await tick()
    expect(q(host, '.select-action-bar')).toBeNull()
    app.unmount()
  })

  it('聚焦模式没有多选入口（决策 4：仅标准模式）', async () => {
    store.sessions = [row('1')]
    const { host, app } = mountPanel('focus')
    await tick()
    expect(q(host, '.select-toggle-btn')).toBeNull()
    expect(q(host, '.pane-detail .header-actions')).toBeTruthy()
    app.unmount()
  })

  it('工作区会话列表头部不再放多选图标；右键「多选归档」进入选择态', async () => {
    store.sessions = [row('1'), row('2')]
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    expect(q(host, '.select-toggle-btn')).toBeNull()
    expect(qa(host, '.pane-detail .header-actions button').some((b) => b.getAttribute('aria-label') === '多选归档')).toBe(false)

    rowEl(host, '1').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await tick()
    expect(menuItem('多选归档')).toBeTruthy()
    menuItem('多选归档')!.click()
    await tick()
    expect(q(host, '.select-action-bar')).toBeTruthy()
    expect(qa(host, '.session-select-checkbox').length).toBe(2)
    app.unmount()
  })

  it('选择模式：行点击=勾选，运行中行复选框禁用且点行不选中', async () => {
    store.sessions = [row('1'), row('2'), row('3', 'RUNNING')]
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    expect(qa(host, '.pane-detail .session-item').length).toBe(3)

    await enterSelectViaMenu(host, '1')
    // 选择态：行首是复选框
    expect(qa(host, '.session-select-checkbox').length).toBe(3)
    // 运行中（RUNNING）不可选
    expect((rowEl(host, '3').querySelector('.session-select-checkbox') as HTMLInputElement).disabled).toBe(true)

    rowEl(host, '1').click()
    await tick()
    expect(q(host, '.select-count')!.textContent).toContain('已选 1')
    expect((rowEl(host, '1').querySelector('.session-select-checkbox') as HTMLInputElement).checked).toBe(true)

    // 再点一次取消勾选
    rowEl(host, '1').click()
    await tick()
    expect(q(host, '.select-count')!.textContent).toContain('已选 0')

    // 点运行中的行不会选中
    rowEl(host, '3').click()
    await tick()
    expect(q(host, '.select-count')!.textContent).toContain('已选 0')
    app.unmount()
  })

  it('非选择模式：行点击=打开会话', async () => {
    store.sessions = [row('1')]
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    ;(host.querySelector('.pane-detail .session-item') as HTMLElement).click()
    await tick()
    expect(routerPush).toHaveBeenCalledWith('/tasks/1')
    app.unmount()
  })

  it('非选择模式：点未读会话不等待 markAsRead 完成即导航（技术方案 2026-12-29 D5）', async () => {
    let resolveRead!: () => void
    store.markAsRead.mockImplementationOnce(() => new Promise<void>((r) => { resolveRead = r }))
    store.sessions = [{ ...row('1'), unread: true }]
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    rowEl(host, '1').click()
    await tick()
    expect(store.markAsRead).toHaveBeenCalledWith('1')
    expect(routerPush).toHaveBeenCalledWith('/tasks/1')
    resolveRead()
    app.unmount()
  })

  it('批量归档：确认后调 archiveSessions，toast 提示并退出选择态', async () => {
    store.sessions = [row('1'), row('2'), row('3', 'RUNNING')]
    store.archiveSessions.mockImplementation(async () => ({ archived: 2, skipped: 1 }))
    // 本用例点「归档」= 确认
    messageBoxConfirm.mockImplementationOnce(async () => {})
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    await enterSelectViaMenu(host, '1')
    rowEl(host, '1').click()
    rowEl(host, '2').click()
    await tick()
    expect(q(host, '.select-count')!.textContent).toContain('已选 2')

    ;(q(host, '.select-archive-btn') as HTMLElement).click()
    await tick(10)

    // 确认弹窗文案明示运行中自动跳过（C14）
    expect(messageBoxConfirm).toHaveBeenCalledTimes(1)
    expect(String(messageBoxConfirm.mock.calls[0][0])).toContain('运行中的任务将自动跳过')
    expect(store.archiveSessions).toHaveBeenCalledWith(['1', '2'])
    expect(messageSuccess).toHaveBeenCalledWith('已归档 2 个，1 个跳过')
    // 退出选择态
    expect(q(host, '.select-action-bar')).toBeNull()
    app.unmount()
  })

  it('批量归档：取消确认框不发起归档，选择态保留', async () => {
    store.sessions = [row('1')]
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    await enterSelectViaMenu(host, '1')
    rowEl(host, '1').click()
    await tick()
    ;(q(host, '.select-archive-btn') as HTMLElement).click()
    await tick()
    // 默认 confirm 实现永不 resolve（= 用户未确认）：不发起归档
    expect(store.archiveSessions).not.toHaveBeenCalled()
    // 选择态与勾选都保留
    expect(q(host, '.select-action-bar')).toBeTruthy()
    expect(q(host, '.select-count')!.textContent).toContain('已选 1')
    app.unmount()
  })

  it('选择模式下右键菜单的单条归档入口禁用（与底部批量操作条互斥）', async () => {
    store.sessions = [row('1')]
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    await enterSelectViaMenu(host, '1')
    rowEl(host, '1').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await tick()
    expect(menuItem('多选归档')).toBeUndefined()
    const archiveItem = menuItem('归档')
    expect(archiveItem).toBeTruthy()
    expect(archiveItem!.className).toContain('disabled')
    expect(archiveItem!.getAttribute('title')).toContain('多选模式')
    app.unmount()
  })
})

describe('TaskIndexPanel 新建会话入口', () => {
  it('新建会话是列表上方的宽按钮：带头像式图标与「新会话」文案，头部不再有「+」图标', async () => {
    store.sessions = [row('1'), row('2')]
    const { host, app } = mountPanel()
    await tick()

    const btn = q(host, '.new-session-btn')!
    expect(btn).toBeTruthy()
    expect(btn.textContent).toContain('新会话')
    // 图标与文案同在按钮内（不再靠 title tooltip 传达语义）；
    // jsdom 未注册 element-plus 组件，el-icon 以未知元素渲染，故按标签名取
    expect(btn.querySelector('.new-session-label')).toBeTruthy()
    expect(btn.querySelector('el-icon')).toBeTruthy()

    // 头部只剩模式切换（聚焦 / 收藏）/ 刷新：原「+」新建图标已移除
    const headerIcons = qa(host, '.pane-groups .header-actions button')
    expect(headerIcons.length).toBe(3)
    expect(headerIcons.some(b => b.title === '新任务')).toBe(false)

    // 按钮必须排在滚动列表之前：任务再多也不必滚到底才能新建
    const content = q(host, '.panel-content')!
    expect(btn.compareDocumentPosition(content) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    app.unmount()
  })

  it('点击宽按钮仍走 newTask（与原先头部「+」同一事件）', async () => {
    store.sessions = [row('1')]
    const onNewTask = vi.fn()
    const { host, app } = mountPanel('standard', { onNewTask })
    await tick()
    ;(q(host, '.new-session-btn') as HTMLElement).click()
    await tick()
    expect(onNewTask).toHaveBeenCalledTimes(1)
    app.unmount()
  })

  it('离开聚焦时回到工作区列表，不留在之前打开的分组', async () => {
    store.sessions = [row('1')]
    store.activeSessionId = '1'
    const listMode = ref<'standard' | 'focus'>('standard')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      setup() {
        return () => h(TaskIndexPanel as any, {
          collapsed: false,
          listMode: listMode.value,
          'onUpdate:listMode': (mode: 'standard' | 'focus') => { listMode.value = mode },
          onToggle: () => {},
          onNewTask: () => {},
          onNewTaskFromGroup: () => {},
        })
      },
    })
    app.use(createPinia())
    app.mount(host)
    await tick()
    await openGroup(host)
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(true)

    q(host, '.mode-toggle-btn')!.click()
    await tick()
    expect(listMode.value).toBe('focus')
    q(host, '.pane-groups .back-pill-btn')!.click()
    await tick()
    expect(listMode.value).toBe('standard')
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(false)
    expect(q(host, '.pane-title')!.textContent).toBe('工作区')

    await openGroup(host)
    q(host, '.mode-toggle-btn')!.click()
    await tick()
    q(host, '.mode-toggle-btn')!.click()
    await tick()
    expect(listMode.value).toBe('standard')
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(false)
    app.unmount()
  })

  it('聚焦模式同样提供新建会话入口', async () => {
    const { host, app } = mountPanel('focus')
    await tick()
    const btn = q(host, '.new-session-btn')!
    expect(btn).toBeTruthy()
    const content = q(host, '.panel-content')!
    expect(btn.compareDocumentPosition(content) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    app.unmount()
  })
})

describe('TaskIndexPanel 工作区会话列表的聚焦入口', () => {
  function mountLive(initial: 'standard' | 'folded' = 'standard') {
    const listMode = ref<'standard' | 'focus' | 'folded'>(initial)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      setup() {
        return () => h(TaskIndexPanel as any, {
          collapsed: false,
          listMode: listMode.value,
          'onUpdate:listMode': (mode: 'standard' | 'focus' | 'folded') => { listMode.value = mode },
          onToggle: () => {},
          onNewTask: () => {},
          onNewTaskFromGroup: () => {},
        })
      },
    })
    app.use(createPinia())
    app.mount(host)
    return { host, app, listMode }
  }

  it('会话列表头部有聚焦铃铛，点击后直接进入聚焦列表', async () => {
    store.sessions = [row('1', 'RUNNING')]
    const { host, app, listMode } = mountLive()
    await tick()
    expect(q(host, '.pane-groups .l2-focus-btn')).toBeNull()
    await openGroup(host)

    const btn = q(host, '.pane-detail .l2-focus-btn')!
    expect(btn).toBeTruthy()
    expect(btn.getAttribute('aria-label')).toBe('聚焦模式：查看所有待处理与运行中任务')
    expect(btn.querySelector('.btn-dot')).toBeTruthy()
    const headerIcons = qa(host, '.pane-detail .header-actions button')
    expect(headerIcons[0]).toBe(btn)

    btn.click()
    await tick()
    expect(listMode.value).toBe('focus')
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(false)
    expect(q(host, '.pane-title')!.textContent).toBe('聚焦')
    expect(store.fetchFocusSessions).toHaveBeenCalled()
    app.unmount()
  })

  it('已归档视图点聚焦铃铛：停在聚焦列表，不被当前已归档会话拽回已归档视图', async () => {
    const archived = { ...row('9'), status: 'ARCHIVED' }
    store.sessions = [row('1')]
    store.archivedSessions = [archived]
    store.archivedLoaded = true
    store.activeSessionId = '9'
    store.getSessionEntity.mockImplementation((id: string) =>
      id === '9' ? archived : store.sessions.find((s: any) => String(s.id) === String(id)))
    const { host, app, listMode } = mountLive()
    await tick()

    ;(q(host, '.session-group--archive-entry .archive-entry-row') as HTMLElement).click()
    await tick()
    expect(q(host, '.pane-detail .l2-title')!.textContent).toBe('已归档')

    ;(q(host, '.pane-detail .l2-focus-btn') as HTMLElement).click()
    await tick()
    await tick()
    expect(listMode.value).toBe('focus')
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(false)
    expect(q(host, '.pane-title')!.textContent).toBe('聚焦')

    store.getSessionEntity.mockImplementation((id: string) =>
      store.sessions.find((s: any) => String(s.id) === String(id))
      ?? store.favoriteSessions.find((s: any) => String(s.id) === String(id)))
    store.activeSessionId = null
    app.unmount()
  })

  it('从会话列表进入聚焦后再返回，停在工作区总览', async () => {
    store.sessions = [row('1')]
    store.activeSessionId = '1'
    const { host, app, listMode } = mountLive()
    await tick()
    await openGroup(host)
    q(host, '.pane-detail .l2-focus-btn')!.click()
    await tick()
    expect(listMode.value).toBe('focus')

    q(host, '.pane-groups .back-pill-btn')!.click()
    await tick()
    expect(listMode.value).toBe('standard')
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(false)
    expect(q(host, '.pane-title')!.textContent).toBe('工作区')
    app.unmount()
  })

  it('折叠区里的工作区会话列表同样能直接进入聚焦', async () => {
    store.sessions = [{ ...row('1'), workspace: '/opt/mao-data/workspace/1/projects/a' }]
    foldedGroupsRef.current = new Set(['CLOUD:/opt/mao-data/workspace/1/projects/a'])
    const { host, app, listMode } = mountLive('folded')
    await tick()
    await openGroup(host)
    expect(q(host, '.pane-detail .l2-focus-btn')).toBeTruthy()

    q(host, '.pane-detail .l2-focus-btn')!.click()
    await tick()
    expect(listMode.value).toBe('focus')
    expect(q(host, '.pane-title')!.textContent).toBe('聚焦')
    app.unmount()
  })

  it('多选中点聚焦入口：退出多选并进入聚焦', async () => {
    store.sessions = [row('1'), row('2')]
    const { host, app, listMode } = mountLive()
    await tick()
    await openGroup(host)
    await enterSelectViaMenu(host, '1')
    expect(q(host, '.select-action-bar')).toBeTruthy()

    q(host, '.pane-detail .l2-focus-btn')!.click()
    await tick()
    expect(listMode.value).toBe('focus')
    expect(q(host, '.select-action-bar')).toBeNull()
    app.unmount()
  })
})

describe('TaskIndexPanel 分组「+」新建任务的工作区沿用', () => {
  const feishuRow = (id: string) => ({
    ...row(id),
    workspace: '/opt/mao-data/workspace/feishu-chat/2/oc_4fc3cb715272aae592213f167743846d',
    projectKey: 'feishu-chat-2-oc_4fc3cb715272aae592213f167743846d',
  })
  const groupAddBtn = (host: HTMLElement) =>
    qa(host, '.group-add-btn').find(b => b.title === '在该分组新建任务')!

  it('飞书群分组点「+」：带出该群工作区与复用标记（回归：掉到临时工作区）', async () => {
    store.sessions = [feishuRow('1')]
    const onNewTaskFromGroup = vi.fn()
    const { host, app } = mountPanel('standard', { onNewTaskFromGroup })
    await tick()
    await openGroup(host)
    groupAddBtn(host).click()
    await tick()
    expect(onNewTaskFromGroup).toHaveBeenCalledTimes(1)
    const payload = onNewTaskFromGroup.mock.calls[0][0]
    expect(payload.workspace).toBe('/opt/mao-data/workspace/feishu-chat/2/oc_4fc3cb715272aae592213f167743846d')
    expect(payload.reuseWorkspace).toBe(true)
    // 通道 projectKey 是通道标识不是项目 slug，不得带给后端（曾致「工作区不存在」）
    expect(payload.cloudProjectKey).toBeUndefined()
    app.unmount()
  })

  it('共享云项目分组点「+」：仍带项目键，不预填工作区', async () => {
    store.sessions = [{ ...row('1'), workspace: '/opt/mao-data/workspace/2/projects/mao', projectKey: 'mao' }]
    const onNewTaskFromGroup = vi.fn()
    const { host, app } = mountPanel('standard', { onNewTaskFromGroup })
    await tick()
    await openGroup(host)
    groupAddBtn(host).click()
    await tick()
    const payload = onNewTaskFromGroup.mock.calls[0][0]
    expect(payload.cloudProjectKey).toBe('mao')
    expect(payload.workspace).toBeUndefined()
    expect(payload.reuseWorkspace).toBeUndefined()
    app.unmount()
  })

  it('临时工作区分组点「+」：不预填任何工作区', async () => {
    store.sessions = [row('1')]
    const onNewTaskFromGroup = vi.fn()
    const { host, app } = mountPanel('standard', { onNewTaskFromGroup })
    await tick()
    await openGroup(host)
    groupAddBtn(host).click()
    await tick()
    const payload = onNewTaskFromGroup.mock.calls[0][0]
    expect(payload.workspace).toBeUndefined()
    expect(payload.reuseWorkspace).toBeUndefined()
    expect(payload.cloudProjectKey).toBeUndefined()
    app.unmount()
  })
})

describe('TaskIndexPanel 右键菜单删除路径', () => {
  it('非选择态右键「删除」直接删除，不再进二次确认', async () => {
    store.sessions = [row('1'), row('2')]
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    rowEl(host, '1').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await tick()

    menuItem('删除')!.click()
    await tick(10)

    // 不弹确认箱，也不进行内确认态：点完即删
    expect(messageBoxConfirm).not.toHaveBeenCalled()
    expect(rowEl(host, '1')).toBeNull()
    expect(menuItem('删除')).toBeUndefined()
    expect(host.textContent).not.toContain('确认删除')
    app.unmount()
  })

  it('多选态右键删除直接生效，并同步剔除勾选集：计数不虚高、批量归档不误报「跳过」', async () => {
    store.sessions = [row('1'), row('2'), row('3')]
    // 与真实 store 同口径：按实体存在性过滤 targets，已删除的 id 计入 skipped
    store.archiveSessions.mockImplementation(async (ids: string[]) => {
      const targets = ids.filter(id => store.sessions.some((s: any) => String(s.id) === id))
      return { archived: targets.length, skipped: ids.length - targets.length }
    })
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    await enterSelectViaMenu(host, '1')
    rowEl(host, '1').click()
    rowEl(host, '2').click()
    rowEl(host, '3').click()
    await tick()
    expect(q(host, '.select-count')!.textContent).toContain('已选 3')

    // 选择态右键删除第 2 行：直接删除，不走确认弹窗
    rowEl(host, '2').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await tick()
    menuItem('删除')!.click()
    await tick(10)
    expect(messageBoxConfirm).not.toHaveBeenCalled()

    // 行消失，且勾选集同步剔除：界面上剩 2 行，计数必须是「已选 2」
    expect(rowEl(host, '2')).toBeNull()
    expect(q(host, '.select-count')!.textContent).toContain('已选 2')

    // 再点批量归档：只传仍在勾选集的 id，不带着已删除的会话去计「跳过」
    messageBoxConfirm.mockImplementationOnce(async () => {})
    ;(q(host, '.select-archive-btn') as HTMLElement).click()
    await tick(10)

    expect(store.archiveSessions).toHaveBeenCalledWith(['1', '3'])
    expect(messageSuccess).toHaveBeenCalledWith('已归档 2 个')
    app.unmount()
  })
})

describe('TaskIndexPanel 宽度阈值', () => {
  const panel = (host: HTMLElement) => host.querySelector('.task-index-panel')!

  it('≥148px 显示「工作区」标题（窄窗口默认栏宽也能看到）', async () => {
    mockPanelWidth = 148
    const { host, app } = mountPanel()
    await tick()
    expect(panel(host).classList.contains('header-condensed')).toBe(false)
    expect(q(host, '.panel-title')!.textContent).toBe('工作区')
    app.unmount()
  })

  it('<148px 隐藏「工作区」标题（极窄栏把宽度让给图标）', async () => {
    mockPanelWidth = 147
    const { host, app } = mountPanel()
    await tick()
    expect(panel(host).classList.contains('header-condensed')).toBe(true)
    expect(q(host, '.panel-title')).toBeNull()
    app.unmount()
  })

  it('148–199px 仍不显示行内操作按钮（行内阈值独立保持 200px）', async () => {
    mockPanelWidth = 148
    store.sessions = [row('1')]
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    // 标题回来了，但 .session-item-actions 依旧被 showItemActions 门控
    expect(panel(host).classList.contains('header-condensed')).toBe(false)
    expect(panel(host).classList.contains('actions-hidden')).toBe(true)
    expect(q(rowEl(host, '1'), '.session-item-actions')).toBeNull()
    app.unmount()
  })

  it('拖窄跨越 148px 时标题实时隐藏（走 ResizeObserver）', async () => {
    mockPanelWidth = 280
    const { host, app } = mountPanel()
    await tick()
    expect(q(host, '.panel-title')!.textContent).toBe('工作区')

    mockPanelWidth = 147
    ;(globalThis as any).__resizeCallbacks.forEach((cb: () => void) => cb())
    await tick()
    expect(q(host, '.panel-title')).toBeNull()

    mockPanelWidth = 148
    ;(globalThis as any).__resizeCallbacks.forEach((cb: () => void) => cb())
    await tick()
    expect(q(host, '.panel-title')!.textContent).toBe('工作区')
    app.unmount()
  })
})

describe('TaskIndexPanel 组内排序（任务树活跃优先）', () => {
  const OLD = '2026-11-01T00:00:00'
  const MID = '2026-11-10T00:00:00'
  const NEW = '2026-11-15T00:00:00'

  // 判定读 store 实时表与边路缓存：每组用例自带实现，复位避免污染后续
  beforeEach(() => {
    store.getSideTasks.mockReset()
    store.getSideTasks.mockImplementation(() => [])
    store.sessionPendingApprovals.clear()
    store.sessionPendingQuestions.clear()
  })

  const order = (host: HTMLElement) =>
    qa(host, '.pane-detail .session-item').map((el) => el.getAttribute('data-session-id'))
  const sides = (map: Record<string, any[]>) =>
    store.getSideTasks.mockImplementation((id: string) => map[String(id)] ?? [])

  it('边路任务在跑：自身已完成的主任务也顶到组内最前', async () => {
    store.sessions = [
      { ...row('1', 'COMPLETED'), updatedAt: OLD },
      { ...row('2', 'COMPLETED'), updatedAt: NEW },
    ]
    sides({ '1': [{ id: 11, phase: 'RUNNING', title: '边路' }] })
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    // 1 虽旧，但边路在跑 → 活跃档前置
    expect(order(host)).toEqual(['1', '2'])
    app.unmount()
  })

  it('主轮次已完成但仍有子代理时提升并标注后台执行中', async () => {
    store.sessions = [
      { ...row('1', 'COMPLETED'), updatedAt: OLD },
      { ...row('2', 'COMPLETED'), updatedAt: NEW },
    ]
    store.getSessionDispatch.mockImplementation((id: string) => id === '1' ? {
      sessionId: 1, mainState: 'IDLE', activeChildren: 2, queuePausedReason: 'CHILDREN_ACTIVE',
    } : undefined)
    const { host, app } = mountPanel()
    try {
      await tick()
      await openGroup(host)
      expect(order(host)).toEqual(['1', '2'])
      expect(host.textContent).toContain('后台执行中')
    } finally {
      app.unmount()
      store.getSessionDispatch.mockReset()
    }
  })

  it('服务端 treeRunning=true（本地无边路缓存）同样提升', async () => {
    store.sessions = [
      { ...row('1', 'COMPLETED'), updatedAt: OLD, treeRunning: true },
      { ...row('2', 'COMPLETED'), updatedAt: NEW },
    ]
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    expect(order(host)).toEqual(['1', '2'])
    app.unmount()
  })

  it('边路有待审批 / 有待回答同样提升（D2：两者同档）', async () => {
    store.sessions = [
      { ...row('1', 'COMPLETED'), updatedAt: OLD, treePendingApprovalCount: 1 },
      { ...row('2', 'COMPLETED'), updatedAt: NEW, treePendingQuestionCount: 1 },
      { ...row('3', 'COMPLETED'), updatedAt: MID },
    ]
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    // 1、2 提升，同档内按 updatedAt DESC；3 无信号沉底
    expect(order(host)).toEqual(['2', '1', '3'])
    app.unmount()
  })

  it('treeRunning=false 时不信边路缓存里的残留活跃态（D4 守卫）', async () => {
    store.sessions = [
      { ...row('1', 'COMPLETED'), updatedAt: OLD, treeRunning: false },
      { ...row('2', 'COMPLETED'), updatedAt: NEW },
    ]
    sides({ '1': [{ id: 11, phase: 'RUNNING', title: '残留' }] })
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    // 服务端已判定整树无活跃相位：残留活跃态不抢位，按 updatedAt 排
    expect(order(host)).toEqual(['2', '1'])
    app.unmount()
  })

  it('回归：主任务自身运行中仍优先（原第一档行为不回退）', async () => {
    store.sessions = [
      { ...row('1', 'RUNNING'), running: true, updatedAt: OLD },
      { ...row('2', 'COMPLETED'), updatedAt: NEW },
    ]
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    expect(order(host)).toEqual(['1', '2'])
    app.unmount()
  })

  it('同档内仍按 updatedAt DESC（活跃行之间不插队乱序）', async () => {
    store.sessions = [
      { ...row('1', 'COMPLETED'), updatedAt: OLD },
      { ...row('2', 'RUNNING'), running: true, updatedAt: MID },
      { ...row('3', 'COMPLETED'), updatedAt: NEW },
    ]
    sides({ '1': [{ id: 11, phase: 'RUNNING', title: '边路' }] })
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    // 1（11-01）与 2（11-10）同处活跃档 → 2 在前；3 更新但无信号沉底
    expect(order(host)).toEqual(['2', '1', '3'])
    app.unmount()
  })

  it('分组「+」兜底取组内最近更新的会话（D6：不再假设首行最新）', async () => {
    store.sessions = [
      { ...row('1', 'COMPLETED'), updatedAt: OLD, agentId: '9', treeRunning: true },
      { ...row('2', 'COMPLETED'), updatedAt: NEW, agentId: '7' },
    ]
    const spy = vi.fn()
    const { host, app } = mountPanel('standard', { onNewTaskFromGroup: spy })
    await tick()
    await openGroup(host)
    ;(q(host, '.group-add-btn') as HTMLElement).click()
    await tick()
    // 1 被顶到首行但更新更旧：兜底来源必须是最近更新的 2，不是 sessions[0]
    expect(order(host)).toEqual(['1', '2'])
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ agentId: '7' }))
    app.unmount()
  })
})

describe('TaskIndexPanel 移动端抽屉', () => {
  function setViewport(width: number) {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width })
    window.dispatchEvent(new Event('resize'))
  }

  it('拉窄跨过 768px 自动收起左栏；抽屉态隐藏拖拽手柄，选中会话后收起', async () => {
    const { usePanelLayout } = await import('../../composables/usePanelLayout')
    const layout = usePanelLayout()
    layout.leftCollapsed.value = false
    try {
      setViewport(375)
      expect(layout.isMobileViewport.value).toBe(true)
      expect(layout.leftCollapsed.value).toBe(true)

      // 用户点顶栏按钮展开抽屉
      layout.leftCollapsed.value = false
      store.sessions = [row('1')]
      const { host, app } = mountPanel()
      await tick()
      expect(q(host, '.resize-handle')).toBeNull()

      await openGroup(host)
      rowEl(host, '1').click()
      await tick()
      expect(routerPush).toHaveBeenCalledWith('/tasks/1')
      expect(layout.leftCollapsed.value).toBe(true)
      app.unmount()
    } finally {
      setViewport(1024)
      layout.leftCollapsed.value = false
    }
  })

  it('桌面宽度下选中会话不收起左栏，拖拽手柄保留', async () => {
    const { usePanelLayout } = await import('../../composables/usePanelLayout')
    const layout = usePanelLayout()
    layout.leftCollapsed.value = false
    store.sessions = [row('1')]
    const { host, app } = mountPanel()
    await tick()
    expect(q(host, '.resize-handle')).toBeTruthy()
    await openGroup(host)
    rowEl(host, '1').click()
    await tick()
    expect(layout.leftCollapsed.value).toBe(false)
    app.unmount()
  })
})

describe('TaskIndexPanel 右键菜单视觉与目标行锚定', () => {
  it('右键工作区行打开紧凑分组菜单并锚定目标行，Esc 后清除锚定', async () => {
    store.sessions = [row('1')]
    const { host, app } = mountPanel()
    await tick()

    const header = q(host, '.pane-groups .group-header')!
    expect(header.classList.contains('is-context-target')).toBe(false)

    header.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 160 }))
    await tick()

    expect(header.classList.contains('is-context-target')).toBe(true)
    const menu = document.querySelector('.task-context-menu.task-context-menu--group')
    expect(menu).toBeTruthy()
    expect(menu!.getAttribute('role')).toBe('menu')
    const rename = menuItem('重命名')
    expect(rename).toBeTruthy()
    expect(rename!.querySelector('svg.context-menu-icon')).toBeTruthy()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await tick()
    expect(header.classList.contains('is-context-target')).toBe(false)
    expect(document.querySelector('.task-context-menu')).toBeNull()
    app.unmount()
  })

  it('右键会话行打开带语义分组分割线的菜单并锚定目标行，点击空白后清除', async () => {
    store.sessions = [row('1'), row('2')]
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)

    const targetRow = rowEl(host, '2')
    targetRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 140, clientY: 200 }))
    await tick()

    expect(targetRow.classList.contains('is-context-target')).toBe(true)
    expect(rowEl(host, '1').classList.contains('is-context-target')).toBe(false)
    const menu = document.querySelector('.task-context-menu')
    expect(menu).toBeTruthy()
    // 分享/导出 | 收藏/编辑/更换头像/归档/多选归档 | 删除 -> 2 条分割线；无自定义头像时不渲染「恢复默认头像」
    expect(menu!.querySelectorAll('.context-menu-divider')).toHaveLength(2)
    expect(menu!.querySelectorAll('.context-menu-item svg.context-menu-icon')).toHaveLength(8)
    expect(menuItem('多选归档')).toBeTruthy()

    document.body.click()
    await tick()
    expect(targetRow.classList.contains('is-context-target')).toBe(false)
    expect(document.querySelector('.task-context-menu')).toBeNull()
    app.unmount()
  })
})

describe('TaskIndexPanel 右键菜单外点首击不穿透', () => {
  // 原生菜单语义：菜单开着时菜单外的第一击只关菜单、不触发下方元素（macOS/Windows 一致）。
  // 回归：实现靠 document bubble click 关菜单时，点击会先落到目标行（误进 pwdkeeper 会话列表）再关菜单
  it('分组菜单开着点其他分组行：只关菜单不进入该分组，第二击才进入', async () => {
    store.sessions = [
      row('1'),
      { ...row('2'), executionMode: 'LOCAL', workspace: '/tmp/workspace', summary: '你好', title: '你好' },
    ]
    const { host, app } = mountPanel()
    await tick()
    const headers = qa(host, '.pane-groups .group-header:not(.archive-entry-row)')
    expect(headers).toHaveLength(2)

    headers[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 160 }))
    await tick()
    expect(document.querySelector('.task-context-menu--group')).toBeTruthy()

    // 首击点另一分组行：只关菜单，不进入其会话列表
    headers[1].click()
    await tick()
    expect(document.querySelector('.task-context-menu')).toBeNull()
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(false)

    // 菜单已关后的第二击正常生效
    headers[1].click()
    await tick()
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(true)
    app.unmount()
  })

  it('会话行菜单开着点另一行：只关菜单不打开会话，第二击才打开', async () => {
    store.sessions = [row('1'), row('2')]
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    rowEl(host, '2').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 140, clientY: 200 }))
    await tick()
    expect(document.querySelector('.task-context-menu')).toBeTruthy()

    rowEl(host, '1').click()
    await tick()
    expect(document.querySelector('.task-context-menu')).toBeNull()
    expect(routerPush).not.toHaveBeenCalled()

    rowEl(host, '1').click()
    await tick()
    expect(routerPush).toHaveBeenCalledWith('/tasks/1')
    app.unmount()
  })
})

describe('TaskIndexPanel 本地工作区设备名', () => {
  it('LOCAL 分组在工作区名称后展示（设备名称），优先设备清单最新名', async () => {
    store.myDevices = {
      localDevices: [{ deviceId: 'dev-1', deviceName: '书房 Mac' }],
      onlineClients: [],
    }
    store.sessions = [
      { ...row('1'), executionMode: 'LOCAL', workspace: '/Users/me/default', targetDeviceId: 'dev-1', targetDeviceName: '旧名字' },
    ]
    const { host, app } = mountPanel()
    await tick()
    const header = q(host, '.pane-groups .group-header')!
    expect(header.querySelector('.group-label')!.textContent).toBe('default')
    expect(header.querySelector('.group-device-name')!.textContent).toBe('（书房 Mac）')
    app.unmount()
  })

  it('不同设备的同名本地工作区各自成组，不并在一起', async () => {
    store.myDevices = {
      localDevices: [
        { deviceId: 'dev-a', deviceName: '阿里云ECS' },
        { deviceId: 'dev-b', deviceName: '家里Ubuntu' },
      ],
      onlineClients: [],
    }
    store.sessions = [
      { ...row('1'), executionMode: 'LOCAL', workspace: '/home/ubuntu/default', targetDeviceId: 'dev-a', targetDeviceName: 'dev-a' },
      { ...row('2'), executionMode: 'LOCAL', workspace: '/home/ubuntu/default', targetDeviceId: 'dev-b', targetDeviceName: 'dev-b' },
    ]
    const { host, app } = mountPanel()
    await tick()
    const headers = qa(host, '.pane-groups .group-header:not(.archive-entry-row)')
    expect(headers.length).toBe(2)
    expect(headers.map((el) => el.querySelector('.group-device-name')?.textContent).sort()).toEqual(['（家里Ubuntu）', '（阿里云ECS）'])
    // 每组只归属自己设备的会话（点开分组透传的 groupKey 不同）
    expect(new Set(headers.map((el) => el.querySelector('.group-label')?.textContent)).size).toBe(1)
    app.unmount()
  })

  it('非 LOCAL 分组不追加括号设备名', async () => {
    store.sessions = [
      { ...row('1'), targetDeviceId: 'dev-1', targetDeviceName: '书房 Mac' },
    ]
    const { host, app } = mountPanel()
    await tick()
    const header = q(host, '.pane-groups .group-header')!
    expect(header.querySelector('.group-device-name')).toBeNull()
    app.unmount()
  })
})

describe('TaskIndexPanel 会话头像（右键菜单）', () => {
  const avatarRow = (id: string, avatarUrl?: string | null) => ({ ...row(id), avatarUrl })

  it('会话菜单提供「更换头像」；已设置头像才追加「恢复默认头像」，点击经 store 清空', async () => {
    store.sessions = [row('1'), avatarRow('2', '/uploads/old.png')]
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)

    // 未设置头像：只有「更换头像」，点击后菜单关闭
    rowEl(host, '1').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 140, clientY: 200 }))
    await tick()
    expect(menuItem('更换头像')).toBeTruthy()
    expect(menuItem('恢复默认头像')).toBeUndefined()
    menuItem('更换头像')!.click()
    await tick()
    expect(document.querySelector('.task-context-menu')).toBeNull()

    // 已设置头像：追加「恢复默认头像」，点击恢复默认
    rowEl(host, '2').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 140, clientY: 200 }))
    await tick()
    const reset = menuItem('恢复默认头像')
    expect(reset).toBeTruthy()
    reset!.click()
    await tick()
    expect(store.updateSessionAvatar).toHaveBeenCalledWith('2', null)
    app.unmount()
  })

  it('「更换头像」上传流：png 上传并回写 store，非法类型拦截不发起上传', async () => {
    store.sessions = [row('1')]
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)

    const input = q(host, '.session-avatar-input') as HTMLInputElement
    expect(input).toBeTruthy()

    // 真实时序：右键出菜单 → 点「更换头像」（菜单关闭，目标会话保留）→ 文件选择回来
    rowEl(host, '1').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 140, clientY: 200 }))
    await tick()
    menuItem('更换头像')!.click()
    await tick()
    expect(document.querySelector('.task-context-menu')).toBeNull()

    // 非图片类型：直接拦截，不发起上传
    const bad = new File(['x'], 'a.txt', { type: 'text/plain' })
    Object.defineProperty(input, 'files', { value: [bad], configurable: true })
    input.dispatchEvent(new Event('change'))
    await tick()
    expect(messageWarning).toHaveBeenCalledWith('请选择 jpg、png 或 webp 图片')
    expect(uploadImages).not.toHaveBeenCalled()
    expect(store.updateSessionAvatar).not.toHaveBeenCalled()

    // png：上传成功后回写 store 并提示
    const good = new File(['x'], 'a.png', { type: 'image/png' })
    Object.defineProperty(input, 'files', { value: [good], configurable: true })
    input.dispatchEvent(new Event('change'))
    await tick()
    expect(uploadImages).toHaveBeenCalledTimes(1)
    expect(store.updateSessionAvatar).toHaveBeenCalledWith('1', '/uploads/avatar-a.png')
    expect(messageSuccess).toHaveBeenCalledWith('头像已更新')
    app.unmount()
  })

  it('已设置自定义头像的会话行：磁贴渲染为图片，未设置的仍是关键词', async () => {
    store.sessions = [row('1'), avatarRow('2', '/uploads/old.png')]
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    expect(rowEl(host, '2').querySelector('.avatar .avatar-photo')).toBeTruthy()
    expect(rowEl(host, '1').querySelector('.avatar .avatar-photo')).toBeNull()
    app.unmount()
  })

  it('4 字关键词按两行渲染（每行 2 字），2 字仍是单行', async () => {
    store.sessions = [
      { ...row('1'), titleMark: '本地目录' },
      { ...row('2'), titleMark: '登录' },
    ]
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    const four = qa(rowEl(host, '1'), '.avatar .avatar-lines > span')
    expect(four.map(el => el.textContent?.trim())).toEqual(['本地', '目录'])
    expect(rowEl(host, '2').querySelector('.avatar .avatar-lines')).toBeNull()
    expect(rowEl(host, '2').querySelector('.avatar')?.textContent).toContain('登录')
    app.unmount()
  })
})

describe('TaskIndexPanel 分组菜单「更换头像」', () => {
  // 回归：分组头像上传原先只在第二层头部（点大头像），第一层右键菜单没有入口
  it('分组菜单提供「更换头像」：未进入第二层也能右键上传，回写右键时的分组 key', async () => {
    store.sessions = [
      row('1'),
      { ...row('2'), executionMode: 'LOCAL', workspace: '/tmp/workspace' },
    ]
    const { host, app } = mountPanel()
    await tick()
    const headers = qa(host, '.pane-groups .group-header:not(.archive-entry-row)')
    expect(headers).toHaveLength(2)

    // 在第一层列表直接右键分组（未进入第二层）：菜单含「更换头像」，点击后关闭
    headers[1].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 160 }))
    await tick()
    const item = menuItem('更换头像')
    expect(item).toBeTruthy()
    item!.click()
    await tick()
    expect(document.querySelector('.task-context-menu')).toBeNull()

    // 文件选择回来：png 上传并回写右键时的分组 key（非当前 viewingGroup）
    const input = q(host, '.group-avatar-input') as HTMLInputElement
    expect(input).toBeTruthy()
    const good = new File(['x'], 'a.png', { type: 'image/png' })
    Object.defineProperty(input, 'files', { value: [good], configurable: true })
    input.dispatchEvent(new Event('change'))
    await tick()
    expect(uploadImages).toHaveBeenCalledTimes(1)
    expect(setGroupAvatarSpy).toHaveBeenCalledWith('LOCAL:/tmp/workspace', '/uploads/avatar-a.png')
    app.unmount()
  })
})

describe('TaskIndexPanel 共享工作区名称与头像（归工作区所有，成员共用一份）', () => {
  const sharedRow = (id: string) => ({
    ...row(id),
    sharedWorkspaceId: 12,
    workspace: '/opt/mao-data/workspace/shared-workspaces/12',
    projectKey: 'shared-workspace-12',
  })

  async function openSharedGroupMenu(host: HTMLElement) {
    const header = q(host, '.pane-groups .group-header')!
    header.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 160 }))
    await tick()
  }

  it('管理员改名写工作区本身（PATCH），不写个人别名', async () => {
    store.sessions = [sharedRow('1')]
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ data: { id: 12, name: '新名字', avatarUrl: null } } as never)
    const { host, app } = mountPanel()
    await tick()
    await openSharedGroupMenu(host)
    menuItem('重命名')!.click()
    await tick()

    const input = q(host, '.group-rename-input') as HTMLInputElement
    expect(input).toBeTruthy()
    input.value = '新名字'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await tick()

    expect(patch).toHaveBeenCalledWith('/shared-workspaces/12', { name: '新名字' })
    patch.mockRestore()
    app.unmount()
  })

  it('管理员换头像写工作区本身（PATCH），不写个人偏好', async () => {
    store.sessions = [sharedRow('1')]
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ data: { id: 12, name: '共享工作区 12', avatarUrl: '/uploads/avatar-a.png' } } as never)
    const { host, app } = mountPanel()
    await tick()
    await openSharedGroupMenu(host)
    menuItem('更换头像')!.click()
    await tick()

    const input = q(host, '.group-avatar-input') as HTMLInputElement
    const good = new File(['x'], 'a.png', { type: 'image/png' })
    Object.defineProperty(input, 'files', { value: [good], configurable: true })
    input.dispatchEvent(new Event('change'))
    await tick()

    expect(uploadImages).toHaveBeenCalledTimes(1)
    expect(patch).toHaveBeenCalledWith('/shared-workspaces/12', { avatarUrl: '/uploads/avatar-a.png' })
    expect(setGroupAvatarSpy).not.toHaveBeenCalled()
    patch.mockRestore()
    app.unmount()
  })

  it('第二层头部的头像按钮：右键不再直接恢复默认头像', async () => {
    store.sessions = [sharedRow('1')]
    rememberSharedWorkspaceAvatar(12, '/uploads/ws-a.png')
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ data: {} } as never)
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)

    const btn = q(host, '.l2-avatar-btn') as HTMLButtonElement
    // 提示只说明左键行为，不再引导右键恢复默认
    expect(btn.getAttribute('title')).toBe('点击更换头像')
    btn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await tick()

    // 右键不再写工作区头像（共享工作区此前会直接 PATCH 清空）
    expect(patch).not.toHaveBeenCalled()
    expect(setGroupAvatarSpy).not.toHaveBeenCalled()
    patch.mockRestore()
    app.unmount()
  })

  it('普通成员：分组菜单没有重命名与头像入口，折叠照常', async () => {
    store.sessions = [sharedRow('1')]
    store.getSharedWorkspaceRole.mockReturnValue('MEMBER')
    const { host, app } = mountPanel()
    await tick()
    await openSharedGroupMenu(host)

    expect(menuItem('重命名')).toBeUndefined()
    expect(menuItem('更换头像')).toBeUndefined()
    expect(menuItem('折叠工作区')).toBeTruthy()

    // 第二层头像按钮：标为不可用，点击只给原因，不弹文件选择。
    // 菜单开着时第一击只关菜单，第二击才进入分组。
    await openGroup(host)
    await openGroup(host)
    const btn = q(host, '.l2-avatar-btn') as HTMLButtonElement
    expect(btn.getAttribute('aria-disabled')).toBe('true')
    btn.click()
    await tick()
    expect(messageWarning).toHaveBeenCalledWith('仅管理员可修改工作区头像')
    app.unmount()
  })
})

describe('TaskIndexPanel 行内归档二段确认', () => {
  // 回归：行内归档按钮是悬停单击，易误触直接把任务移出主列表；改原位确认（与删除确认同款）
  it('点归档先原位确认：确认后才归档，取消退回单按钮且不归档', async () => {
    store.sessions = [row('1')]
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)

    // 点行内归档按钮：进入确认态，未发起归档
    const archiveBtn = rowEl(host, '1').querySelector('.action-archive') as HTMLElement
    expect(archiveBtn).toBeTruthy()
    archiveBtn.click()
    await tick()
    expect(store.archiveSession).not.toHaveBeenCalled()
    const confirmBtn = rowEl(host, '1').querySelector('.action-confirm') as HTMLButtonElement
    expect(confirmBtn).toBeTruthy()
    expect(confirmBtn.getAttribute('title')).toBe('确认归档')

    // 取消：退回单按钮态，仍不归档
    ;(rowEl(host, '1').querySelector('.action-cancel') as HTMLElement).click()
    await tick()
    expect(store.archiveSession).not.toHaveBeenCalled()
    expect(rowEl(host, '1').querySelector('.action-archive')).toBeTruthy()

    // 再次进入确认态并确认：发起归档
    ;(rowEl(host, '1').querySelector('.action-archive') as HTMLElement).click()
    await tick()
    ;(rowEl(host, '1').querySelector('.action-confirm') as HTMLElement).click()
    await tick()
    expect(store.archiveSession).toHaveBeenCalledWith('1')
    app.unmount()
  })
})

describe('TaskIndexPanel 头部定位按钮', () => {
  const locateBtn = (host: HTMLElement) =>
    qa(host, '.header-actions button').find((b) => b.getAttribute('aria-label') === '定位当前会话')

  it('未打开会话时不显示；打开后工作区列表点击即推入该会话所在分组，第二层头部同样可定位', async () => {
    store.sessions = [row('1')]
    const { host, app } = mountPanel()
    await tick()
    expect(locateBtn(host)).toBeUndefined()

    store.activeSessionId = '1'
    await tick()
    const btn = locateBtn(host)
    expect(btn).toBeTruthy()

    // 第一层点击：推入会话所在分组的任务列表页
    btn!.click()
    await tick()
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(true)
    // 第二层头部同样提供定位入口
    expect(locateBtn(host)).toBeTruthy()
    app.unmount()
  })

  it('定位已归档会话：进入第二层已归档列表并定位到该行', async () => {
    const archived = { ...row('9'), status: 'ARCHIVED' }
    store.sessions = [row('2')]
    store.archivedSessions = [archived]
    store.getSessionEntity.mockImplementation((id: string) =>
      id === '9' ? archived : store.sessions.find((s: any) => String(s.id) === String(id)))
    store.activeSessionId = '9'
    const { host, app } = mountPanel()
    await tick()
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(false)

    locateBtn(host)!.click()
    await tick()
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(true)
    expect(q(host, '.pane-detail .l2-title')!.textContent).toBe('已归档')
    expect(rowEl(host, '9')).toBeTruthy()
    // 还原实体查找口径，避免实现残留影响后续用例
    store.getSessionEntity.mockImplementation((id: string) =>
      store.sessions.find((s: any) => String(s.id) === String(id)))
    app.unmount()
  })

  it('工作区列表末尾的「已归档」伪工作区：点击进入第二层展示归档会话，返回回到工作区列表', async () => {
    const archived = { ...row('9'), status: 'ARCHIVED' }
    store.sessions = [row('1')]
    store.archivedSessions = [archived]
    store.archivedLoaded = true
    const { host, app } = mountPanel()
    await tick()

    const rows = qa(host, '.pane-groups .session-group')
    const entry = q(host, '.session-group--archive-entry .archive-entry-row')!
    expect(entry).toBeTruthy()
    expect(rows[rows.length - 1]).toBe(q(host, '.session-group--archive-entry'))
    expect(entry.textContent).toContain('已归档')
    expect(entry.textContent).toContain('1 个会话')
    expect(entry.querySelector('.avatar-kind.kind-archive')).toBeTruthy()

    entry.click()
    await tick()
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(true)
    expect(q(host, '.pane-detail .l2-title')!.textContent).toBe('已归档')
    expect(q(host, '.pane-detail .l2-meta')!.textContent).toBe('1 个会话')
    expect(q(host, '.pane-detail .session-item')).toBeTruthy()
    expect(rowEl(host, '9')).toBeTruthy()
    // 已加载过则静默刷新一次
    expect(store.fetchArchivedSessions).toHaveBeenCalledWith(true)

    ;(q(host, '.pane-detail .back-pill-btn') as HTMLElement).click()
    await tick()
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(false)
    app.unmount()
  })

  it('聚焦模式点击定位：留在聚焦列表，不推入分组', async () => {
    store.sessions = [row('1')]
    store.activeSessionId = '1'
    const { host, app } = mountPanel('focus')
    await tick()
    locateBtn(host)!.click()
    await tick()
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(false)
    app.unmount()
  })
})


describe('折叠区（folded）交互', () => {
  /** CLOUD 分组 key 由 workspace（含 /projects/）推导：cloudRow 造出互不相同的分组 */
  function cloudRow(id: string, projectName: string, overrides: Record<string, unknown> = {}) {
    return { ...row(id), workspace: `/opt/mao-data/workspace/1/projects/${projectName}`, ...overrides }
  }
  const groupKey = (projectName: string) => `CLOUD:/opt/mao-data/workspace/1/projects/${projectName}`
  const locateBtn = (host: HTMLElement) =>
    qa(host, '.header-actions button').find((b) => b.getAttribute('aria-label') === '定位当前会话')

  it('标准列表：≥10 个可见组时折叠入口行插在第 10 行，副标题显示 n个工作区', async () => {
    store.sessions = Array.from({ length: 12 }, (_, i) => cloudRow(String(i + 1), `p${i}`))
    foldedGroupsRef.current = new Set([groupKey('p0'), groupKey('p1')])
    const { host, app } = mountPanel()
    await tick()

    const rows = qa(host, '.pane-groups .session-group:not(.session-group--archive-entry)')
    // 12 组 - 2 折叠 + 1 入口行 = 11 行
    expect(rows.length).toBe(11)
    const entry = q(host, '.session-group--fold-entry')!
    expect(entry).toBeTruthy()
    // 第 10 行（0-based 9）
    expect(rows.indexOf(entry)).toBe(9)
    expect(entry.textContent).toContain('折叠区')
    expect(entry.textContent).toContain('2个工作区')
    app.unmount()
  })

  it('标准列表：可见组不足 10 个时入口行放末尾；折叠组有待处理时副标题切换并加红点', async () => {
    store.sessions = [
      cloudRow('1', 'a'),
      cloudRow('2', 'b', { phase: 'WAITING_APPROVAL' }),
      cloudRow('3', 'c'),
    ]
    foldedGroupsRef.current = new Set([groupKey('b'), groupKey('c')])
    const { host, app } = mountPanel()
    await tick()

    const rows = qa(host, '.pane-groups .session-group:not(.session-group--archive-entry)')
    expect(rows.length).toBe(2) // 1 可见组 + 1 入口行
    const entry = q(host, '.session-group--fold-entry')!
    expect(rows.indexOf(entry)).toBe(rows.length - 1)
    expect(entry.textContent).toContain('1个待处理')
    expect(entry.querySelector('.has-pending')).toBeTruthy()
    app.unmount()
  })

  it('无折叠组（含全部为死 key）时不渲染入口行', async () => {
    store.sessions = [cloudRow('1', 'a')]
    foldedGroupsRef.current = new Set(['LOCAL:/gone/dir'])
    const { host, app } = mountPanel()
    await tick()
    expect(q(host, '.session-group--fold-entry')).toBeNull()
    expect(qa(host, '.pane-groups .session-group:not(.session-group--archive-entry)').length).toBe(1)
    app.unmount()
  })

  it('点击入口行触发 update:listMode=folded', async () => {
    store.sessions = [cloudRow('1', 'a')]
    foldedGroupsRef.current = new Set([groupKey('a')])
    const onListMode = vi.fn()
    const { host, app } = mountPanel('standard', { 'onUpdate:listMode': onListMode })
    await tick()
    ;(q(host, '.session-group--fold-entry .fold-entry-row') as HTMLElement).click()
    await tick()
    expect(onListMode).toHaveBeenCalledWith('folded')
    app.unmount()
  })

  it('折叠页第一层：只渲染折叠组、无新会话按钮、无归档区、有返回 pill；返回触发 standard', async () => {
    store.sessions = [cloudRow('1', 'a'), cloudRow('2', 'b')]
    foldedGroupsRef.current = new Set([groupKey('b')])
    const onListMode = vi.fn()
    const { host, app } = mountPanel('folded', { 'onUpdate:listMode': onListMode })
    await tick()

    // L1 只渲染折叠组（不含 a），且无折叠入口行 / 已归档入口行
    const groupRows = qa(host, '.pane-groups .session-group')
    expect(groupRows.length).toBe(1)
    expect(groupRows[0].textContent).toContain('t2')
    expect(q(host, '.session-group--fold-entry')).toBeNull()
    expect(q(host, '.session-group--archive-entry')).toBeNull()
    // L1 折叠页无「新会话」按钮（L2 组内新会话保留，不在本断言范围）
    expect(q(host, '.pane-groups .cta-wrap .new-session-btn')).toBeNull()
    expect(q(host, '.pane-groups .cta-wrap .back-pill-btn')).toBeTruthy()

    ;(q(host, '.cta-wrap .back-pill-btn') as HTMLElement).click()
    await tick()
    expect(onListMode).toHaveBeenCalledWith('standard')
    app.unmount()
  })

  it('折叠页 Esc 回标准列表', async () => {
    store.sessions = [cloudRow('1', 'a')]
    foldedGroupsRef.current = new Set([groupKey('a')])
    const onListMode = vi.fn()
    // Esc 走 document 级监听，不需要 host 断言
    const { app } = mountPanel('folded', { 'onUpdate:listMode': onListMode })
    await tick()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await tick()
    expect(onListMode).toHaveBeenCalledWith('standard')
    app.unmount()
  })

  it('标准列表分组右键：菜单首项「折叠工作区」，点击调 foldGroup + toast', async () => {
    store.sessions = [cloudRow('1', 'a')]
    const { host, app } = mountPanel()
    await tick()
    ;(q(host, '.pane-groups .group-header') as HTMLElement).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await tick()
    const foldItem = menuItem('折叠工作区')
    expect(foldItem).toBeTruthy()
    const firstItem = document.querySelector('.task-context-menu .context-menu-item') as HTMLElement
    expect(firstItem.textContent?.trim()).toBe('折叠工作区')
    foldItem!.click()
    await tick()
    expect(foldGroupSpy).toHaveBeenCalledWith(groupKey('a'))
    expect(unfoldGroupSpy).not.toHaveBeenCalled()
    expect(messageSuccess).toHaveBeenCalledWith('已折叠')
    app.unmount()
  })

  it('折叠页分组右键：菜单首项「移出折叠区」，点击调 unfoldGroup + toast', async () => {
    store.sessions = [cloudRow('1', 'a')]
    foldedGroupsRef.current = new Set([groupKey('a')])
    const { host, app } = mountPanel('folded')
    await tick()
    ;(q(host, '.pane-groups .group-header') as HTMLElement).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await tick()
    const unfoldItem = menuItem('移出折叠区')
    expect(unfoldItem).toBeTruthy()
    const firstItem = document.querySelector('.task-context-menu .context-menu-item') as HTMLElement
    expect(firstItem.textContent?.trim()).toBe('移出折叠区')
    unfoldItem!.click()
    await tick()
    expect(unfoldGroupSpy).toHaveBeenCalledWith(groupKey('a'))
    expect(foldGroupSpy).not.toHaveBeenCalled()
    expect(messageSuccess).toHaveBeenCalledWith('已移出折叠区')
    app.unmount()
  })

  it('折叠页点定位（目标组不在折叠区）：info 提示不跳转', async () => {
    store.sessions = [cloudRow('1', 'a')]
    store.activeSessionId = '1'
    foldedGroupsRef.current = new Set<string>()
    const { host, app } = mountPanel('folded')
    await tick()
    locateBtn(host)!.click()
    await tick()
    expect(messageInfo).toHaveBeenCalledWith('当前会话不在折叠区')
    expect(q(host, '.pane-detail .session-item')).toBeNull()
    app.unmount()
  })

  it('折叠页点定位（目标组已折叠）：直接进入其二级页，折叠集合不变', async () => {
    store.sessions = [cloudRow('1', 'a')]
    store.activeSessionId = '1'
    foldedGroupsRef.current = new Set([groupKey('a')])
    const { host, app } = mountPanel('folded')
    await tick()
    locateBtn(host)!.click()
    await tick()
    // 二级页渲染该组会话，折叠集合未被改动
    expect(q(host, '.pane-detail .session-item')).toBeTruthy()
    expect(foldGroupSpy).not.toHaveBeenCalled()
    expect(unfoldGroupSpy).not.toHaveBeenCalled()
    app.unmount()
  })

  it('folded 态程序化定位（深链 / 搜索激活指向未折叠组）：自动切回 standard 再定位', async () => {
    // 与手动 Aim 的 info 提示区分：程序化 reveal 必须始终可导航（方案 §5.5 唯一改动点）
    store.sessions = [cloudRow('1', 'a'), cloudRow('2', 'b')]
    foldedGroupsRef.current = new Set([groupKey('b')])
    const onListMode = vi.fn()
    const { host, app } = mountPanel('folded', { 'onUpdate:listMode': onListMode })
    await tick()
    expect(q(host, '.pane-detail .session-item')).toBeNull()

    // 模拟深链 / 搜索激活：activeSession 变化触发 sidebarRevealKey watch → 自动定位
    store.activeSessionId = '1'
    await tick()
    expect(onListMode).toHaveBeenCalledWith('standard')
    expect(q(host, '.pane-detail .session-item')).toBeTruthy()
    app.unmount()
  })

  it('folded 态程序化定位（目标组已折叠）：留在折叠态直接开其二级页', async () => {
    store.sessions = [cloudRow('1', 'a')]
    foldedGroupsRef.current = new Set([groupKey('a')])
    const onListMode = vi.fn()
    const { host, app } = mountPanel('folded', { 'onUpdate:listMode': onListMode })
    await tick()
    store.activeSessionId = '1'
    await tick()
    expect(onListMode).not.toHaveBeenCalled()
    expect(q(host, '.pane-detail .session-item')).toBeTruthy()
    app.unmount()
  })
})

describe('TaskIndexPanel 已归档视图搜索', () => {
  it('搜索框只搜归档会话：请求带 status=ARCHIVED，结果可恢复/删除且不重复打已归档标签；离开范围清空关键词', async () => {
    const archived1 = { ...row('9'), status: 'ARCHIVED', title: '毒舌吐槽', summary: '毒舌吐槽' }
    const archived2 = { ...row('8'), status: 'ARCHIVED', title: '其他归档', summary: '其他归档' }
    store.sessions = [row('1')]
    store.archivedSessions = [archived1, archived2]
    store.archivedLoaded = true
    const { host, app } = mountPanel()
    await tick()

    ;(q(host, '.archive-entry-row') as HTMLElement).click()
    await tick()
    const input = q(host, '.pane-detail .list-search-input') as HTMLInputElement
    expect(input).toBeTruthy()
    expect(input.getAttribute('placeholder')).toBe('在已归档中搜索')

    filterSessionsMock.mockResolvedValueOnce({
      items: [archived1],
      matches: { 9: { titleHit: true } },
      partial: false,
      scannedSessions: 1,
    })
    input.value = '毒舌'
    input.dispatchEvent(new Event('input'))
    await tick(350)

    expect(filterSessionsMock).toHaveBeenCalledTimes(1)
    expect(filterSessionsMock.mock.calls[0]![0]).toBe('毒舌')
    expect(filterSessionsMock.mock.calls[0]![1]).toMatchObject({ groupKey: null, status: 'ARCHIVED' })
    const resultRows = qa(host, '.pane-detail .filter-result .session-item')
    expect(resultRows.map(el => el.getAttribute('data-session-id'))).toEqual(['9'])
    // 归档视图里每行都是已归档，不再重复打「已归档」标签；行内操作走归档区口径
    expect(resultRows[0].querySelector('.archived-tag')).toBeNull()
    expect(resultRows[0].querySelector('.action-restore')).toBeTruthy()
    expect(resultRows[0].querySelector('.focus-workspace-tag')).toBeTruthy()

    // Esc 先清空关键词并留在已归档视图，再返回完整归档列表
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await tick()
    expect(input.value).toBe('')
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(true)
    expect(qa(host, '.pane-detail .session-item').map(el => el.getAttribute('data-session-id'))).toEqual(['9', '8'])

    // 再次搜索后直接返回：离开已归档范围清空关键词与结果
    filterSessionsMock.mockResolvedValueOnce({
      items: [archived1],
      matches: { 9: { titleHit: true } },
      partial: false,
      scannedSessions: 1,
    })
    input.value = '毒舌'
    input.dispatchEvent(new Event('input'))
    await tick(350)
    expect(listFilter.keyword.value).toBe('毒舌')
    ;(q(host, '.pane-detail .back-pill-btn') as HTMLElement).click()
    await tick()
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(false)
    expect(listFilter.keyword.value).toBe('')
    app.unmount()
  })
})

describe('TaskIndexPanel 列表过滤（技术方案 2026-12-20）', () => {
  const localRow = (id: string, overrides: Record<string, unknown> = {}) =>
    ({ ...row(id), executionMode: 'LOCAL', workspace: '/tmp/workspace', ...overrides })
  const searchInput = (host: HTMLElement, pane = '.pane-detail') =>
    q(host, `${pane} .list-search-input`) as HTMLInputElement | null
  const detailIds = (host: HTMLElement) =>
    qa(host, '.pane-detail .session-item').map((el) => el.getAttribute('data-session-id'))

  async function typeKeyword(input: HTMLInputElement, value: string) {
    input.value = value
    input.dispatchEvent(new Event('input'))
  }

  /** 进入 /tmp/workspace 第二层并输入关键词（防抖尚未触发） */
  async function mountGroupWithKeyword(keyword = '登录') {
    store.sessions = [localRow('1'), localRow('2')]
    const { host, app } = mountPanel()
    await tick()
    await openGroup(host)
    const input = searchInput(host)!
    await typeKeyword(input, keyword)
    return { host, app, input }
  }

  it('搜索框出现在工作区总览 / 折叠区 / 聚焦第一层与任意模式第二层', async () => {
    store.sessions = [localRow('1')]
    const a = mountPanel()
    await tick()
    // 工作区总览第一层：搜索所有工作区（2026-12-28 放开）
    expect(searchInput(a.host, '.pane-groups')).toBeTruthy()
    expect(searchInput(a.host, '.pane-groups')!.getAttribute('aria-label')).toBe('搜索所有工作区的任务')
    await openGroup(a.host)
    expect(q(a.host, '.pane-detail .list-search')).toBeTruthy()
    // 图标 + 输入框：占位文案兼作无障碍名称
    expect(searchInput(a.host)!.getAttribute('aria-label')).toBe('搜索本工作区的任务')
    a.app.unmount()

    const b = mountPanel('focus')
    await tick()
    expect(searchInput(b.host, '.pane-groups')).toBeTruthy()
    expect(searchInput(b.host, '.pane-groups')!.getAttribute('aria-label')).toBe('搜索所有工作区的任务')
    b.app.unmount()

    foldedGroupsRef.current = new Set(['LOCAL:/tmp/workspace'])
    const c = mountPanel('folded')
    await tick()
    // 折叠区第一层与总览同口径：搜所有工作区
    expect(searchInput(c.host, '.pane-groups')).toBeTruthy()
    expect(searchInput(c.host, '.pane-groups')!.getAttribute('aria-label')).toBe('搜索所有工作区的任务')
    // 从折叠页进入的第二层同样是工作区任务列表，照常可搜（方案 §2.3 口径 c）
    await openGroup(c.host)
    expect(searchInput(c.host)).toBeTruthy()
    expect(searchInput(c.host)!.getAttribute('aria-label')).toBe('搜索本工作区的任务')
    c.app.unmount()
  })

  it('工作区总览第一层搜索全部工作区：请求不带 groupKey，结果平铺带工作区标签，Esc 清空恢复分组列表', async () => {
    store.sessions = [localRow('1'), localRow('2', { workspace: '/tmp/other' })]
    const { host, app } = mountPanel()
    await tick()
    const groupHeaders = () => qa(host, '.pane-groups .group-header:not(.archive-entry-row):not(.fold-entry-row)')
    expect(groupHeaders().length).toBe(2)
    expect(q(host, '.pane-groups .session-group--archive-entry')).toBeTruthy()

    filterSessionsMock.mockResolvedValueOnce({
      items: [localRow('1'), localRow('2', { workspace: '/tmp/other' })],
      matches: { 1: { titleHit: true }, 2: { titleHit: false, snippet: '登录失败' } },
      partial: false,
      scannedSessions: 2,
    })
    const input = searchInput(host, '.pane-groups')!
    await typeKeyword(input, '登录')
    await tick(350)

    expect(filterSessionsMock).toHaveBeenCalledTimes(1)
    expect(filterSessionsMock.mock.calls[0]![0]).toBe('登录')
    expect(filterSessionsMock.mock.calls[0]![1]).toMatchObject({ groupKey: null, status: null })
    // 分组列表被平铺结果替换，行首带所属工作区标签；过滤态下已归档入口不显示
    expect(groupHeaders().length).toBe(0)
    expect(qa(host, '.pane-groups .filter-result .session-item').map(el => el.getAttribute('data-session-id'))).toEqual(['2', '1'])
    expect(q(host, '.pane-groups .filter-result .focus-workspace-tag')).toBeTruthy()
    expect(q(host, '.pane-groups .session-group--archive-entry')).toBeNull()

    // Esc 清空关键词：停在总览层，恢复分组列表
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await tick()
    expect(listFilter.keyword.value).toBe('')
    expect(input.value).toBe('')
    expect(groupHeaders().length).toBe(2)
    app.unmount()
  })

  it('边打边搜：300ms 防抖，只搜本工作区（请求带当前分组）；回车跳过防抖立即搜索', async () => {
    const { app, input } = await mountGroupWithKeyword()
    expect(filterSessionsMock).not.toHaveBeenCalled()
    await tick(350)
    expect(filterSessionsMock).toHaveBeenCalledTimes(1)
    expect(filterSessionsMock.mock.calls[0]![0]).toBe('登录')
    expect(filterSessionsMock.mock.calls[0]![1]).toMatchObject({ groupKey: 'LOCAL:/tmp/workspace' })

    await typeKeyword(input, '登录失败')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await tick()
    // 回车立即搜索，并取消还没触发的防抖请求（不会再发第三次）
    expect(filterSessionsMock).toHaveBeenCalledTimes(2)
    expect(filterSessionsMock.mock.calls[1]![0]).toBe('登录失败')
    await tick(350)
    expect(filterSessionsMock).toHaveBeenCalledTimes(2)
    app.unmount()
  })

  it('输入法组合期间不发请求（拼音字母不是关键词），组合结束才算一次输入', async () => {
    const { app, input } = await mountGroupWithKeyword('')
    input.dispatchEvent(new Event('compositionstart'))
    await typeKeyword(input, 'deng')
    await tick(350)
    expect(filterSessionsMock).not.toHaveBeenCalled()

    input.value = '登录'
    input.dispatchEvent(new Event('compositionend'))
    await tick(350)
    expect(filterSessionsMock).toHaveBeenCalledTimes(1)
    expect(filterSessionsMock.mock.calls[0]![0]).toBe('登录')
    app.unmount()
  })

  it('结果原地替换列表：标题高亮、正文命中显示清洗后的摘要、已归档打标签可恢复；多选入口与已归档区隐藏', async () => {
    filterSessionsMock.mockImplementation(async () => ({
      items: [
        { ...localRow('7'), title: '登录问题', summary: '登录问题' },
        { ...localRow('8'), title: '旧登录', summary: '旧登录', status: 'ARCHIVED' },
        { ...localRow('9'), title: '端口排查', summary: '端口排查' },
      ],
      matches: {
        7: { titleHit: true },
        8: { titleHit: true },
        9: { titleHit: false, snippet: '【用户消息】\n张三：登录一直失败，帮我看看' },
      },
      partial: false,
      scannedSessions: 3,
    }))
    const { host, app } = await mountGroupWithKeyword()
    await tick(350)

    // 列表原本的两行被结果替换；命中项里本地没有的会话也能渲染
    expect([...detailIds(host)].sort()).toEqual(['7', '8', '9'])
    // 标题命中：关键词高亮
    expect(qa(rowEl(host, '7'), '.session-title .filter-hit').map((el) => el.textContent)).toEqual(['登录'])
    // 正文命中：副标题换成命中摘要，剥掉 IM 段落包装与发送人前缀，关键词高亮
    const snippet = rowEl(host, '9').querySelector('.filter-snippet')!
    expect(snippet.textContent).toContain('登录一直失败')
    expect(snippet.textContent).not.toContain('张三')
    expect(qa(rowEl(host, '9'), '.filter-hit').map((el) => el.textContent)).toEqual(['登录'])
    // 已归档命中项：打标签，行内操作是「恢复」而不是「归档」
    expect(rowEl(host, '8').querySelector('.archived-tag')!.textContent).toBe('已归档')
    expect(rowEl(host, '8').querySelector('.action-restore')).toBeTruthy()
    expect(rowEl(host, '8').querySelector('.action-archive')).toBeNull()
    // 与多选、已归档入口互斥
    rowEl(host, '7').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await tick()
    expect(menuItem('多选归档')).toBeUndefined()
    document.body.click()
    await tick()
    expect(q(host, '.session-group--archive-entry')).toBeNull()
    expect(q(host, '.filter-result-count')!.textContent).toContain('匹配 3 个')
    app.unmount()
  })

  it('Esc 先清空关键词并停在分组；再按一次才返回分组列表', async () => {
    const { host, app, input } = await mountGroupWithKeyword()
    await tick(350)
    expect(input.value).toBe('登录')

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await tick()
    expect(input.value).toBe('')
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(true)
    // 清空不触发新请求
    expect(filterSessionsMock).toHaveBeenCalledTimes(1)

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await tick()
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(false)
    app.unmount()
  })

  it('离开当前范围即清空关键词：返回分组列表后再进入，是完整列表而不是过滤结果', async () => {
    const { host, app } = await mountGroupWithKeyword()
    await tick(350)
    q(host, '.pane-detail .back-pill-btn')!.click()
    await tick()
    await openGroup(host)
    expect(searchInput(host)!.value).toBe('')
    expect([...detailIds(host)].sort()).toEqual(['1', '2'])
    app.unmount()
  })

  it('从会话列表点聚焦入口：关键词清空，聚焦层按全部工作区搜索', async () => {
    store.sessions = [localRow('1'), localRow('2')]
    const listMode = ref<'standard' | 'focus'>('standard')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      setup() {
        return () => h(TaskIndexPanel as any, {
          collapsed: false,
          listMode: listMode.value,
          'onUpdate:listMode': (mode: 'standard' | 'focus') => { listMode.value = mode },
          onToggle: () => {},
          onNewTask: () => {},
          onNewTaskFromGroup: () => {},
        })
      },
    })
    app.use(createPinia())
    app.mount(host)
    await tick()
    await openGroup(host)
    await typeKeyword(searchInput(host)!, '登录')
    await tick(350)
    expect(filterSessionsMock).toHaveBeenCalledTimes(1)

    q(host, '.pane-detail .l2-focus-btn')!.click()
    await tick()
    expect(listMode.value).toBe('focus')
    expect(searchInput(host, '.pane-groups')!.value).toBe('')
    expect(q(host, '.pane-title')!.textContent).toBe('聚焦')
    app.unmount()
  })

  it('点清空按钮恢复完整列表', async () => {
    const { host, app } = await mountGroupWithKeyword()
    await tick(350)
    expect(q(host, '.pane-detail .session-item')).toBeNull()
    ;(q(host, '.pane-detail .list-search-clear') as HTMLElement).click()
    await tick()
    expect(searchInput(host)!.value).toBe('')
    expect([...detailIds(host)].sort()).toEqual(['1', '2'])
    app.unmount()
  })

  it('聚焦模式搜全部工作区（不带分组），并说明正文的时间范围；正文没扫完时提示结果可能不全', async () => {
    filterSessionsMock.mockImplementation(async () => ({
      items: [{ ...row('7'), title: '登录问题', summary: '登录问题', executionMode: 'LOCAL', workspace: '/tmp/ws-a' }],
      matches: { 7: { titleHit: true } },
      partial: true,
      scannedSessions: 120,
    }))
    const { host, app } = mountPanel('focus')
    await tick()
    await typeKeyword(searchInput(host, '.pane-groups')!, '登录')
    await tick(350)
    expect(filterSessionsMock.mock.calls[0]![1]).toMatchObject({ groupKey: null })
    expect(qa(host, '.pane-groups .session-item').map((el) => el.getAttribute('data-session-id'))).toEqual(['7'])
    expect(host.textContent).toContain('标题不限时间，消息正文限最近 90 天')
    expect(q(host, '.filter-result-hint')!.textContent).toContain('最近活跃的 120 个任务')
    app.unmount()
  })

  it('空结果给范围提示；请求失败给重试入口，重试重新发请求', async () => {
    const { host, app, input } = await mountGroupWithKeyword()
    await tick(350)
    const pane = q(host, '.pane-detail')!
    expect(pane.textContent).toContain('没有匹配的任务')

    filterSessionsMock.mockRejectedValueOnce(new Error('network'))
    await typeKeyword(input, '登录失败')
    await tick(350)
    expect(q(host, '.pane-detail')!.textContent).toContain('搜索失败')

    ;(q(host, '.pane-detail .retry-btn') as HTMLElement).click()
    await tick()
    expect(filterSessionsMock).toHaveBeenCalledTimes(3)
    app.unmount()
  })

  it('过滤态下切到不在结果里的会话（深链 / 顶部搜索跳转）：先清空过滤，再按原流程展示', async () => {
    filterSessionsMock.mockImplementation(async () => ({
      items: [{ ...localRow('7') }],
      matches: { 7: { titleHit: true } },
      partial: false,
      scannedSessions: 1,
    }))
    const { host, app } = await mountGroupWithKeyword()
    await tick(350)
    expect(detailIds(host)).toEqual(['7'])

    store.activeSessionId = '2'
    await tick()
    expect(searchInput(host)!.value).toBe('')
    expect([...detailIds(host)].sort()).toEqual(['1', '2'])
    app.unmount()
  })

  it('点结果行打开会话，过滤态保持（目标就在结果里，不清空）', async () => {
    filterSessionsMock.mockImplementation(async () => ({
      items: [{ ...localRow('7') }],
      matches: { 7: { titleHit: true } },
      partial: false,
      scannedSessions: 1,
    }))
    const { host, app } = await mountGroupWithKeyword()
    await tick(350)

    rowEl(host, '7').click()
    await tick()
    expect(routerPush).toHaveBeenCalledWith('/tasks/7')
    store.activeSessionId = '7'
    await tick()
    expect(searchInput(host)!.value).toBe('登录')
    expect(detailIds(host)).toEqual(['7'])
    app.unmount()
  })

  it('手动刷新后用当前范围重跑过滤', async () => {
    const { host, app } = await mountGroupWithKeyword()
    await tick(350)
    expect(filterSessionsMock).toHaveBeenCalledTimes(1)

    ;(qa(host, '.pane-detail .header-actions button').find((b) => b.getAttribute('aria-label') === '刷新当前分组'))!.click()
    await tick()
    expect(filterSessionsMock).toHaveBeenCalledTimes(2)
    expect(filterSessionsMock.mock.calls[1]![1]).toMatchObject({ groupKey: 'LOCAL:/tmp/workspace' })
    app.unmount()
  })
})


describe('TaskIndexPanel 收藏视图', () => {
  const favRow = (id: string, overrides: Record<string, unknown> = {}) => ({
    ...row(id),
    executionMode: 'LOCAL',
    workspace: '/tmp/workspace',
    isFavorite: true,
    ...overrides,
  })

  it('顶部星标入口切到收藏视图，再点返回工作区', async () => {
    const { host, app } = mountPanel('standard', { 'onUpdate:listMode': (m: string) => { modes.push(m) } })
    await tick()
    const star = q(host, '.pane-groups .favorite-toggle-btn') as HTMLElement
    expect(star).toBeTruthy()
    star.click()
    await tick()
    expect(modes).toContain('favorite')
    app.unmount()

    // 收藏视图再点星标返回工作区
    const b = mountPanel('favorite', { 'onUpdate:listMode': (m: string) => { modes.push(m) } })
    await tick()
    ;(q(b.host, '.pane-groups .favorite-toggle-btn') as HTMLElement).click()
    await tick()
    expect(modes).toContain('standard')
    b.app.unmount()
  })

  it('工作区会话列表点星标留在当前页，只展示本工作区收藏', async () => {
    store.sessions = [
      { ...row('1'), isFavorite: true },
      row('2'),
      { ...row('3'), isFavorite: true, executionMode: 'LOCAL', workspace: '/tmp/other' },
    ]
    store.favoriteSessions = [
      { ...row('1'), isFavorite: true },
      { ...row('3'), isFavorite: true, executionMode: 'LOCAL', workspace: '/tmp/other' },
    ]
    const listMode = ref<'standard' | 'focus' | 'folded' | 'favorite'>('standard')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      setup() {
        return () => h(TaskIndexPanel as any, {
          collapsed: false,
          listMode: listMode.value,
          'onUpdate:listMode': (mode: 'standard' | 'focus' | 'folded' | 'favorite') => { listMode.value = mode },
          onToggle: () => {},
          onNewTask: () => {},
          onNewTaskFromGroup: () => {},
        })
      },
    })
    app.use(createPinia())
    app.mount(host)
    await tick()
    expect(q(host, '.pane-groups .l2-favorite-btn')).toBeNull()
    const tempGroup = qa(host, '.pane-groups .group-header').find((el) => el.textContent?.includes('临时工作区'))
    expect(tempGroup).toBeTruthy()
    tempGroup!.click()
    await tick()

    const btn = q(host, '.pane-detail .l2-favorite-btn')!
    expect(btn).toBeTruthy()
    expect(btn.getAttribute('aria-label')).toBe('只看本工作区的收藏')
    const headerIcons = qa(host, '.pane-detail .header-actions button')
    expect(headerIcons[0].classList.contains('l2-focus-btn')).toBe(true)
    expect(headerIcons[1]).toBe(btn)
    expect(qa(host, '.pane-detail .session-item').map(el => el.getAttribute('data-session-id')).sort()).toEqual(['1', '2'])

    btn.click()
    await tick()
    expect(listMode.value).toBe('standard')
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(true)
    expect(q(host, '.pane-detail .l2-title')!.textContent).toBe('临时工作区')
    expect(qa(host, '.pane-detail .session-item').map(el => el.getAttribute('data-session-id'))).toEqual(['1'])
    expect(q(host, '.pane-detail .l2-meta')!.textContent).toBe('1 个收藏')
    expect(store.fetchFavoriteSessions).toHaveBeenCalled()
    expect(btn.getAttribute('aria-pressed')).toBe('true')

    btn.click()
    await tick()
    expect(qa(host, '.pane-detail .session-item').map(el => el.getAttribute('data-session-id')).sort()).toEqual(['1', '2'])
    expect(btn.getAttribute('aria-pressed')).toBe('false')
    app.unmount()
  })

  it('共享工作区分组头保留收藏星标，不放成员按钮', async () => {
    store.sessions = [{ ...row('1'), sharedWorkspaceId: 7, title: '你好' }]
    const { host, app } = mountPanel('standard')
    await tick()
    const sharedGroup = qa(host, '.pane-groups .group-header').find((el) => el.textContent?.includes('共享工作区 7'))
    expect(sharedGroup).toBeTruthy()
    sharedGroup!.click()
    await tick()

    expect(q(host, '.pane-detail .l2-favorite-btn')).toBeTruthy()
    expect(q(host, '.pane-detail .l2-members-btn')).toBeNull()
    expect(host.querySelector('.pane-detail .header-actions')?.textContent).not.toContain('成员')
    app.unmount()
  })

  it('当前会话在别的工作区时，关掉本工作区收藏筛选仍停在当前工作区', async () => {
    const other = '/tmp/other-workspace'
    store.sessions = [
      row('1'),
      { ...row('2'), executionMode: 'LOCAL', workspace: other },
    ]
    store.activeSessionId = '1'
    const { host, app } = mountPanel('standard')
    await tick()

    const otherGroup = qa(host, '.pane-groups .group-header').find((el) => !el.textContent?.includes('临时工作区'))
    expect(otherGroup).toBeTruthy()
    otherGroup!.click()
    await tick()
    const title = () => q(host, '.pane-detail .l2-title')?.textContent ?? ''
    const opened = title()
    expect(opened).not.toBe('')
    expect(opened).not.toBe('临时工作区')
    expect(qa(host, '.pane-detail .session-item').map(el => el.getAttribute('data-session-id'))).toEqual(['2'])

    const btn = q(host, '.pane-detail .l2-favorite-btn')!
    btn.click()
    await tick()
    expect(title()).toBe(opened)
    expect(q(host, '.pane-detail .l2-meta')!.textContent).toBe('0 个收藏')

    btn.click()
    await tick()
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(true)
    expect(title()).toBe(opened)
    expect(qa(host, '.pane-detail .session-item').map(el => el.getAttribute('data-session-id'))).toEqual(['2'])
    expect(btn.getAttribute('aria-pressed')).toBe('false')

    btn.click()
    await tick()
    ;(q(host, '.pane-detail .back-pill-btn') as HTMLElement).click()
    await tick()
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(false)
    expect(q(host, '.pane-groups .panel-title')!.textContent).toBe('工作区')
    app.unmount()
  })

  it('工作区收藏筛选下搜索只做本地过滤，不走服务端扫描', async () => {
    store.sessions = [
      { ...row('1'), isFavorite: true, title: '收藏甲', summary: '收藏甲' },
      { ...row('2'), isFavorite: true, title: '收藏乙', summary: '收藏乙' },
      row('3'),
    ]
    store.favoriteSessions = [
      { ...row('1'), isFavorite: true, title: '收藏甲', summary: '收藏甲' },
      { ...row('2'), isFavorite: true, title: '收藏乙', summary: '收藏乙' },
    ]
    const { host, app } = mountPanel('standard')
    await tick()
    await openGroup(host)
    q(host, '.pane-detail .l2-favorite-btn')!.click()
    await tick()
    const input = q(host, '.pane-detail .list-search-input') as HTMLInputElement
    input.value = '收藏甲'
    input.dispatchEvent(new Event('input'))
    await tick(350)
    expect(qa(host, '.pane-detail .session-item').map(el => el.getAttribute('data-session-id'))).toEqual(['1'])
    expect(filterSessionsMock).not.toHaveBeenCalled()
    app.unmount()
  })

  it('折叠区里的工作区会话列表同样能只看本工作区收藏', async () => {
    const workspace = '/opt/mao-data/workspace/1/projects/a'
    store.sessions = [
      { ...row('1'), workspace, isFavorite: true },
      { ...row('2'), workspace },
    ]
    store.favoriteSessions = [{ ...row('1'), workspace, isFavorite: true }]
    foldedGroupsRef.current = new Set([`CLOUD:${workspace}`])
    const listMode = ref<'standard' | 'focus' | 'folded' | 'favorite'>('folded')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      setup() {
        return () => h(TaskIndexPanel as any, {
          collapsed: false,
          listMode: listMode.value,
          'onUpdate:listMode': (mode: 'standard' | 'focus' | 'folded' | 'favorite') => { listMode.value = mode },
          onToggle: () => {},
          onNewTask: () => {},
          onNewTaskFromGroup: () => {},
        })
      },
    })
    app.use(createPinia())
    app.mount(host)
    await tick()
    await openGroup(host)
    expect(q(host, '.pane-detail .l2-favorite-btn')).toBeTruthy()

    q(host, '.pane-detail .l2-favorite-btn')!.click()
    await tick()
    expect(listMode.value).toBe('folded')
    expect(q(host, '.sidebar-track')!.classList.contains('is-detail')).toBe(true)
    expect(qa(host, '.pane-detail .session-item').map(el => el.getAttribute('data-session-id'))).toEqual(['1'])
    app.unmount()
  })
  let modes: string[] = []
  beforeEach(() => { modes = [] })

  it('收藏视图：标题、新会话按钮、搜索框保留；平铺全部收藏并显示工作区标签', async () => {
    store.favoriteSessions = [favRow('1'), favRow('2', { workspace: '/tmp/other' })]
    const { host, app } = mountPanel('favorite')
    await tick()
    expect(q(host, '.pane-groups .panel-title')!.textContent).toBe('收藏')
    expect(q(host, '.pane-groups .new-session-btn')).toBeTruthy()
    expect(q(host, '.pane-groups .list-search')).toBeTruthy()
    expect(qa(host, '.pane-groups .session-item').map(el => el.getAttribute('data-session-id'))).toEqual(['1', '2'])
    expect(q(host, '.pane-groups .focus-workspace-tag')).toBeTruthy()
    expect(store.fetchFavoriteSessions).toHaveBeenCalled()
    expect(q(host, '.pane-groups .session-item .row-favorite-star')).toBeTruthy()
    app.unmount()
  })

  it('收藏视图搜索只做本地过滤，不走服务端扫描', async () => {
    store.favoriteSessions = [favRow('1'), favRow('2', { title: '其他会话', summary: '其他会话' })]
    const { host, app } = mountPanel('favorite')
    await tick()
    const input = q(host, '.pane-groups .list-search-input') as HTMLInputElement
    input.value = 't1'
    input.dispatchEvent(new Event('input'))
    await tick(350)
    expect(qa(host, '.pane-groups .session-item').map(el => el.getAttribute('data-session-id'))).toEqual(['1'])
    expect(filterSessionsMock).not.toHaveBeenCalled()
    expect(listFilter.keyword.value).toBe('')
    app.unmount()
  })

  it('收藏视图右键菜单显示「取消收藏」，点击调用 setSessionFavorite(id, false)', async () => {
    store.favoriteSessions = [favRow('1')]
    const { host, app } = mountPanel('favorite')
    await tick()
    rowEl(host, '1').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await tick()
    const item = menuItem('取消收藏')
    expect(item).toBeTruthy()
    item!.click()
    await tick()
    expect(store.setSessionFavorite).toHaveBeenCalledWith('1', false)
    app.unmount()
  })

  it('普通列表右键菜单显示「收藏」，点击调用 setSessionFavorite(id, true)', async () => {
    store.sessions = [row('1')]
    const { host, app } = mountPanel('standard')
    await tick()
    await openGroup(host)
    rowEl(host, '1').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await tick()
    const item = menuItem('收藏')
    expect(item).toBeTruthy()
    item!.click()
    await tick()
    expect(store.setSessionFavorite).toHaveBeenCalledWith('1', true)
    app.unmount()
  })

  it('点击会话行星标收藏 / 取消收藏，不打开会话', async () => {
    store.sessions = [row('1')]
    const { host, app } = mountPanel('standard')
    await tick()
    await openGroup(host)
    const star = q(host, '.pane-detail .session-item .row-favorite-star') as HTMLButtonElement
    expect(star.getAttribute('aria-label')).toBe('收藏')
    star.click()
    await tick()
    expect(store.setSessionFavorite).toHaveBeenCalledWith('1', true)
    app.unmount()

    store.favoriteSessions = [favRow('1')]
    const fav = mountPanel('favorite')
    await tick()
    const favStar = q(fav.host, '.pane-groups .session-item .row-favorite-star') as HTMLButtonElement
    expect(favStar.getAttribute('aria-label')).toBe('取消收藏')
    favStar.click()
    await tick()
    expect(store.setSessionFavorite).toHaveBeenCalledWith('1', false)
    fav.app.unmount()
  })

  it('过滤结果里旁路会话的右键菜单按旁路实体收藏状态显示「取消收藏」', async () => {
    store.filterEntities = new Map([['88', { ...row('88'), title: '搜索命中的会话', isFavorite: true }]])
    listFilter.keyword.value = '搜索'
    listFilter.ids.value = ['88']
    listFilter.matches.value = new Map([['88', { titleHit: true, snippet: null }]])
    listFilter.status.value = 'results'
    const { host, app } = mountPanel('focus')
    await tick()
    const target = rowEl(host, '88')
    expect(target).toBeTruthy()
    target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await tick()
    const item = menuItem('取消收藏')
    expect(item).toBeTruthy()
    item!.click()
    await tick()
    expect(store.setSessionFavorite).toHaveBeenCalledWith('88', false)
    app.unmount()
  })
})
