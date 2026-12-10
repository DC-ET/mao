import { nextTick, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  openSideTaskTabFor,
  removeSessionTabsFor,
  resetNewTaskTabs,
  setTabSending,
  useCenterTabs,
  normalizeSessionTabState,
  createSessionCenterTabsState,
} from './useCenterTabs'
import { clampCenterSplitRatio } from '../types/file-browser'

vi.mock('../stores/session', () => ({
  useSessionStore: () => ({
    setViewingSideTask: vi.fn(),
    markSideTaskRead: vi.fn(async () => undefined),
    getSessionEntity: vi.fn(() => null),
    activeSession: null,
    fileQuoteRevision: vi.fn(() => 0),
  }),
}))

const store = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
})

const SESSION_ID = '42'

function setup() {
  const sessionId = ref<string | null>(SESSION_ID)
  return useCenterTabs(sessionId)
}

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  removeSessionTabsFor(SESSION_ID)
  setTabSending('chat', false)
  // D19 注册表是模块级单例，逐用例清场
  setTabSending('__none__', false)
})

describe('Pane 状态机（分屏方案 §12.1）', () => {
  it('旧结构（无 panes 字段）迁移为单 Pane main 模型', () => {
    const state = normalizeSessionTabState({
      tabs: [{ id: 'file:ws:a', type: 'file', title: 'a' }],
      activeTabId: 'file:ws:a',
    })
    expect(state.panes).toHaveLength(1)
    expect(state.panes[0].id).toBe('main')
    expect(state.panes[0].tabIds).toEqual(['file:ws:a'])
    expect(state.chatPaneId).toBe('main')
    expect(state.activePaneId).toBe('main')
  })

  it('两个不同 Tab 可左右拆分，新 Pane 在末位、方向 horizontal、ratio 0.5', () => {
    const tabs = setup()
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    expect(tabs.splitPane('file:/ws/a.ts', 'right')).toBe(true)
    expect(tabs.panes.value.map(p => p.id)).toEqual(['main', 'secondary'])
    expect(tabs.orientation.value).toBe('horizontal')
    expect(tabs.ratio.value).toBe(0.5)
    // 新 Pane 激活被拖 Tab；焦点跟着新 Pane
    expect(tabs.panes.value[1].tabIds).toEqual(['file:/ws/a.ts'])
    expect(tabs.activePaneId.value).toBe('secondary')
  })

  it('上下拆分方向为 vertical；左拆分时新 Pane 在数组首位', () => {
    const tabs = setup()
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    expect(tabs.splitPane('file:/ws/a.ts', 'top')).toBe(true)
    expect(tabs.orientation.value).toBe('vertical')
    expect(tabs.panes.value.map(p => p.id)).toEqual(['secondary', 'main'])
  })

  it('双 Pane 已满时再拆分被拒绝', () => {
    const tabs = setup()
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    tabs.splitPane('file:/ws/a.ts', 'right')
    expect(tabs.splitPane('chat', 'left')).toBe(false)
    expect(tabs.panes.value).toHaveLength(2)
  })

  it('同 Tab 重复打开只激活原所属 Pane（D18 全局去重）', () => {
    const tabs = setup()
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    tabs.splitPane('file:/ws/a.ts', 'right')
    // 重开同一文件：命中去重 → 聚焦归属 Pane（secondary）并激活
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    expect(tabs.panes.value).toHaveLength(2)
    expect(tabs.panes.value.filter(p => p.tabIds.includes('file:/ws/a.ts'))).toHaveLength(1)
    expect(tabs.activePaneId.value).toBe('secondary')
    expect(tabs.paneActiveTabId('secondary')).toBe('file:/ws/a.ts')
  })

  it('同 Pane 排序保持现有行为（reorderTab 只动本 Pane 顺序）', () => {
    const tabs = setup()
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    tabs.openFileTab('/ws/b.ts', 'b.ts')
    tabs.reorderTab('file:/ws/a.ts', 'file:/ws/b.ts', 'after')
    const paneTabs = tabs.panes.value[0].tabIds
    expect(paneTabs.indexOf('file:/ws/b.ts')).toBeLessThan(paneTabs.indexOf('file:/ws/a.ts'))
  })

  it('跨 Pane 移动 after 放到目标末位，源 Pane 不再保留该 Tab', () => {
    const tabs = setup()
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    tabs.openFileTab('/ws/b.ts', 'b.ts')
    tabs.splitPane('file:/ws/a.ts', 'right')
    expect(tabs.moveTabToPane({ tabId: 'file:/ws/b.ts', fromPaneId: 'main', toPaneId: 'secondary' })).toBe(true)
    expect(tabs.panes.value[0].tabIds).not.toContain('file:/ws/b.ts')
    expect(tabs.panes.value[1].tabIds).toContain('file:/ws/b.ts')
  })

  it('chat 移动只转移 chatPaneId，不产生第二个 chat', () => {
    const tabs = setup()
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    tabs.openFileTab('/ws/b.ts', 'b.ts')
    // b 拆到次屏，a 留在 main：chat 移动后源 Pane 仍有 a，不会触发空源坍缩
    tabs.splitPane('file:/ws/b.ts', 'right')
    expect(tabs.chatPaneId.value).toBe('main')
    expect(tabs.moveTabToPane({ tabId: 'chat', fromPaneId: 'main', toPaneId: 'secondary' })).toBe(true)
    expect(tabs.chatPaneId.value).toBe('secondary')
    // chat 不进入任何 pane.tabIds
    expect(tabs.panes.value.every(p => !p.tabIds.includes('chat'))).toBe(true)
    expect(tabs.panes.value).toHaveLength(2)
  })

  it('chat 移走后源 Pane 变空：整屏收敛并归一化为 main', () => {
    const tabs = setup()
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    tabs.splitPane('file:/ws/a.ts', 'right')
    // main 只剩 chat；把 chat 移到 secondary → main 变空删除，归一化为单 Pane main
    expect(tabs.moveTabToPane({ tabId: 'chat', fromPaneId: 'main', toPaneId: 'secondary' })).toBe(true)
    expect(tabs.panes.value).toHaveLength(1)
    expect(tabs.panes.value[0].id).toBe('main')
    expect(tabs.chatPaneId.value).toBe('main')
  })

  it('源 Pane 变空（不拥有 chat）自动删除并归一化为 main', () => {
    const tabs = setup()
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    tabs.splitPane('file:/ws/a.ts', 'right')
    // 此时 main 只有 chat，secondary 有文件 Tab；把文件 Tab 移回 main → secondary 变空删除
    tabs.moveTabToPane({ tabId: 'file:/ws/a.ts', fromPaneId: 'secondary', toPaneId: 'main' })
    expect(tabs.panes.value).toHaveLength(1)
    expect(tabs.panes.value[0].id).toBe('main')
  })

  it('流式禁移（D19）：sending 的 Tab 拒绝 split / move 且无副作用', () => {
    const tabs = setup()
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    setTabSending('file:/ws/a.ts', true)
    expect(tabs.splitPane('file:/ws/a.ts', 'right')).toBe(false)
    expect(tabs.panes.value).toHaveLength(1)
    setTabSending('file:/ws/a.ts', false)
    expect(tabs.splitPane('file:/ws/a.ts', 'right')).toBe(true)
  })

  it('流式禁移（D19）：chat 流式中跨 Pane 移动被拒绝', () => {
    const tabs = setup()
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    tabs.splitPane('file:/ws/a.ts', 'right')
    setTabSending('chat', true)
    expect(tabs.moveTabToPane({ tabId: 'chat', fromPaneId: 'main', toPaneId: 'secondary' })).toBe(false)
    expect(tabs.chatPaneId.value).toBe('main')
    setTabSending('chat', false)
    expect(tabs.moveTabToPane({ tabId: 'chat', fromPaneId: 'main', toPaneId: 'secondary' })).toBe(true)
  })

  it('关闭激活 Tab 时 Pane 内激活态回退到相邻 Tab', () => {
    const tabs = setup()
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    tabs.openFileTab('/ws/b.ts', 'b.ts')
    // 激活 b 后关闭 b → 回退 a
    tabs.activateTab('file:/ws/b.ts')
    tabs.closeTab('file:/ws/b.ts')
    expect(tabs.activeTabId.value).toBe('file:/ws/a.ts')
  })

  it('closeSplit 保留视觉第一个 Pane 并合并第二个，chat 归属正确', () => {
    const tabs = setup()
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    tabs.splitPane('file:/ws/a.ts', 'right')
    tabs.moveTabToPane({ tabId: 'chat', fromPaneId: 'main', toPaneId: 'secondary' })
    tabs.closeSplit()
    expect(tabs.panes.value).toHaveLength(1)
    expect(tabs.panes.value[0].id).toBe('main')
    expect(tabs.chatPaneId.value).toBe('main')
    expect(tabs.panes.value[0].tabIds).toContain('file:/ws/a.ts')
  })

  it('collapseToPane 保留焦点 Pane 激活态且不丢失另一 Pane 的 Tab', () => {
    const tabs = setup()
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    tabs.openFileTab('/ws/b.ts', 'b.ts')
    tabs.splitPane('file:/ws/b.ts', 'right')
    // 焦点在 secondary（split 聚焦新 Pane），其激活态是 b
    tabs.collapseToPane('secondary')
    expect(tabs.panes.value).toHaveLength(1)
    expect(tabs.panes.value[0].id).toBe('main')
    expect(tabs.panes.value[0].tabIds).toEqual(
      expect.arrayContaining(['file:/ws/a.ts', 'file:/ws/b.ts']),
    )
    expect(tabs.activeTabId.value).toBe('file:/ws/b.ts')
  })

  it('焦点 Pane 切换不改 Tab 归属，激活态持久化跟随焦点 Pane', async () => {
    const tabs = setup()
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    tabs.splitPane('file:/ws/a.ts', 'right')
    tabs.setActivePane('main')
    expect(tabs.activePaneId.value).toBe('main')
    await nextTick()
    // 焦点 Pane 激活态仍是 chat（main 未变），切 Tab 落到焦点 Pane
    tabs.activateTab('chat')
    expect(tabs.chatPaneId.value).toBe('main')
  })

  it('比例钳制：setSplitRatio 钳到 0.25–0.75', () => {
    const tabs = setup()
    tabs.splitPane('chat', 'right')
    tabs.setSplitRatio(0.9)
    expect(tabs.ratio.value).toBe(0.75)
    tabs.setSplitRatio(0.1)
    expect(tabs.ratio.value).toBe(0.25)
    expect(clampCenterSplitRatio(Number.NaN)).toBe(0.5)
  })

  it('占位键 → 真实 sid：整对象迁移后 Pane 结构不丢失（§4.4）', () => {
    const state = createSessionCenterTabsState()
    state.panes = [
      { id: 'main', tabIds: [], activeTabId: 'chat' },
      { id: 'secondary', tabIds: [], activeTabId: 'chat' },
    ]
    state.orientation = 'vertical'
    state.ratio = 0.4
    const migrated = normalizeSessionTabState(JSON.parse(JSON.stringify(state)))
    expect(migrated.panes.map(p => p.id)).toEqual(['main', 'secondary'])
    expect(migrated.orientation).toBe('vertical')
    expect(migrated.ratio).toBe(0.4)
  })

  it('会话删除（removeSessionTabsFor）不残留 Pane 状态', () => {
    const tabs = setup()
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    removeSessionTabsFor(SESSION_ID)
    const fresh = setup()
    expect(fresh.panes.value).toHaveLength(1)
    expect(fresh.panes.value[0].tabIds).toEqual([])
    expect(fresh.activeTabId.value).toBe('chat')
  })

  it('模块级 openSideTaskTabFor：显式 paneId 落到指定 Pane（D17）', () => {
    const tabs = setup()
    // chat 拆分要求源 Pane 有非 chat Tab：先开文件 Tab 再拆出次屏
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    expect(tabs.splitPane('chat', 'right')).toBe(true)
    openSideTaskTabFor(SESSION_ID, 7, '边路任务', 'secondary')
    const tabsAll = setup()
    expect(tabsAll.panes.value.find(p => p.id === 'secondary')?.tabIds).toContain('side:7')
  })

  it('新建态清理（resetNewTaskTabs）后状态回到单 Pane 工厂形态', () => {
    resetNewTaskTabs()
    const tabs = setup()
    expect(tabs.panes.value).toHaveLength(1)
    expect(tabs.panes.value[0].id).toBe('main')
  })

  it('paneView：chat 页签只出现在 chatPaneId 所属 Pane（用户实测：右侧假 chat 页签点击无效）', () => {
    const tabs = setup()
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    tabs.openFileTab('/ws/b.ts', 'b.ts')
    // b 拆到右侧：main 保留 chat + a，secondary 只有 b
    expect(tabs.splitPane('file:/ws/b.ts', 'right')).toBe(true)
    const mainView = tabs.paneView('main')
    const secondaryView = tabs.paneView('secondary')
    // main（chat 归属 Pane）：chat 在首位
    expect(mainView[0]).toMatchObject({ id: 'chat', type: 'chat' })
    // secondary：不得渲染假 chat 页签（此前恒补导致右侧也出现「主会话」）
    expect(secondaryView.some(t => t.type === 'chat')).toBe(false)
    expect(secondaryView.map(t => t.id)).toEqual(['file:/ws/b.ts'])
    // chat 移到 secondary：两屏都仍有 Tab，双 Pane 保持——main 视图不再含 chat（修复前恒补假 chat）
    expect(tabs.moveTabToPane({ tabId: 'chat', fromPaneId: 'main', toPaneId: 'secondary' })).toBe(true)
    expect(tabs.panes.value).toHaveLength(2)
    expect(tabs.paneView('main').some(t => t.type === 'chat')).toBe(false)
    expect(tabs.paneView('secondary')[0]).toMatchObject({ id: 'chat' })
  })
})
