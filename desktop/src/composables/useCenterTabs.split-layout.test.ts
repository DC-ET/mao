// 分屏布局偏好持久化与 Tab 跨 Pane 移动的回归（D14 / D19 相关契约）。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { ref } from 'vue'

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
  // clearAll 系清理按 length + key(i) 遍历，stub 必须实现（node 环境无原生 localStorage）
  get length() { return store.size },
  key: (i: number) => [...store.keys()][i] ?? null,
})

const { closePaneRestoreWindow, openPaneRestoreWindow, resetCenterTabs, useCenterTabs, removeSessionTabsFor } = await import('./useCenterTabs')
const { readCenterSplitLayout } = await import('../utils/center-split-layout')
const { getPersistedCenterPanes } = await import('../utils/center-panes')

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  // 还原窗口是模块级状态（按会话 Set）：每个用例先强制关闭，避免上一个用例泄漏
  closePaneRestoreWindow('100')
  closePaneRestoreWindow('200')
  closePaneRestoreWindow('300')
  for (const sid of ['100', '200', '300']) removeSessionTabsFor(sid)
})

/** node 环境没有 window：stub 分屏可用视口（>768px）。 */
function stubDesktopViewport(width = 1440): void {
  vi.stubGlobal('window', Object.defineProperties({}, {
    innerWidth: { value: width, configurable: true },
    innerHeight: { value: 900, configurable: true },
  }))
}

function panesKey(sid: string): string {
  return `mao:center-panes:${sid}`
}

function persistedRecord(sid: string) {
  return getPersistedCenterPanes(sid)
}

describe('分屏偏好持久化正向闭环', () => {
  it('会话 A 调好偏好 → 切到会话 B 拆分：新拆分必须用上偏好比例（0.65），不回退 0.5', () => {
    const sid = ref<string | null>('100')
    const tabsA = useCenterTabs(sid)
    tabsA.openFileTab('/w/a.ts', 'a.ts')
    expect(tabsA.splitPane('file:/w/a.ts', 'bottom')).toBe(true)
    tabsA.setSplitRatio(0.65)
    expect(readCenterSplitLayout()).toMatchObject({ orientation: 'vertical', ratio: 0.65 })

    // 切到从未分屏的会话 B（工厂初始态不得覆盖偏好）
    sid.value = '200'
    const tabsB = useCenterTabs(sid)
    tabsB.openFileTab('/w/b.ts', 'b.ts')
    expect(tabsB.splitPane('file:/w/b.ts', 'bottom')).toBe(true)
    // D14：偏好供下次分屏使用——B 的初始 ratio 应为 0.65 而非 0.5
    expect(tabsB.ratio.value).toBe(0.65)
    expect(tabsB.orientation.value).toBe('vertical')
  })

  it('方向切换作为用户操作出口落偏好：A 切横向后，新会话拆分 ratio 仍保持偏好值', () => {
    const sid = ref<string | null>('300')
    const tabs = useCenterTabs(sid)
    tabs.openFileTab('/w/c.ts', 'c.ts')
    tabs.splitPane('file:/w/c.ts', 'bottom')
    tabs.setSplitRatio(0.6)
    // 用户点分隔条上的「切换为左右布局」
    tabs.setSplitOrientation('horizontal')
    expect(readCenterSplitLayout()).toMatchObject({ orientation: 'horizontal', ratio: 0.6 })

    // 另一个会话按新偏好方向拆分：ratio 读偏好 0.6
    sid.value = '301'
    removeSessionTabsFor('301')
    const tabs2 = useCenterTabs(sid)
    tabs2.openFileTab('/w/d.ts', 'd.ts')
    tabs2.splitPane('file:/w/d.ts', 'left')
    expect(tabs2.orientation.value).toBe('horizontal')
    expect(tabs2.ratio.value).toBe(0.6)
  })
})

describe('流式中的 Tab 允许跨 Pane 移动（原 D19 注册表已删除）', () => {
  it('移动流式边路 Tab 不被拒绝（防 D19 回归）', () => {
    const tabs = useCenterTabs(ref<string | null>('1'))
    tabs.openSideTaskTab(55, 'A')
    tabs.openFileTab('/w/x.ts', 'x.ts')
    tabs.splitPane('chat', 'right')
    expect(tabs.moveTabToPane({ tabId: 'side:55', fromPaneId: 'main', toPaneId: 'secondary' })).toBe(true)
  })
})

// ===== Pane 归属持久化（center-pane-persistence §2/§3）=====

describe('Pane 归属写点（notifyTabsChanged 非 syncOnly）', () => {
  it('split / move / close / activate 各触发一次且内容正确；文件 Tab 被过滤剔除', () => {
    stubDesktopViewport()
    const tabs = useCenterTabs(ref<string | null>('100'))
    tabs.openSideTaskTab(11, '边路 A')
    tabs.openSideTaskTab(12, '边路 B')
    tabs.openFileTab('/w/x.ts', 'x.ts')
    expect(tabs.splitPane('side:12', 'right')).toBe(true)
    let rec = persistedRecord('100')
    expect(rec).not.toBeNull()
    // main：chat（不进 tabIds）+ side:11 + 文件 Tab（被过滤）；secondary：side:12
    expect(rec?.panes.find(p => p.id === 'main')?.tabIds).toEqual(['side:11'])
    expect(rec?.panes.find(p => p.id === 'secondary')?.tabIds).toEqual(['side:12'])
    expect(rec?.chatPaneId).toBe('main')

    // 跨 Pane 移动后写点更新
    expect(tabs.moveTabToPane({ tabId: 'side:11', fromPaneId: 'main', toPaneId: 'secondary' })).toBe(true)
    rec = persistedRecord('100')
    expect(rec?.panes.find(p => p.id === 'secondary')?.tabIds).toEqual(['side:12', 'side:11'])
    expect(rec?.panes.find(p => p.id === 'main')?.tabIds).toEqual([])

    // 焦点 Pane 内激活另一个 Tab
    tabs.activateInPane('secondary', 'side:12')
    rec = persistedRecord('100')
    expect(rec?.panes.find(p => p.id === 'secondary')?.activeTabId).toBe('side:12')
    expect(rec?.activePaneId).toBe('secondary')

    // 关闭 Tab 后写点更新
    tabs.closeTab('side:11')
    rec = persistedRecord('100')
    expect(rec?.panes.find(p => p.id === 'secondary')?.tabIds).toEqual(['side:12'])
  })

  it('收敛单屏后 key 被删：closeTab 路径', () => {
    stubDesktopViewport()
    const tabs = useCenterTabs(ref<string | null>('100'))
    tabs.openSideTaskTab(11, 'A')
    expect(tabs.splitPane('side:11', 'right')).toBe(true)
    expect(persistedRecord('100')).not.toBeNull()
    tabs.closeTab('side:11')
    expect(persistedRecord('100')).toBeNull()
  })

  it('收敛单屏后 key 被删：collapseToPane 路径', () => {
    stubDesktopViewport()
    const tabs = useCenterTabs(ref<string | null>('200'))
    tabs.openSideTaskTab(21, 'A')
    tabs.splitPane('side:21', 'right')
    expect(persistedRecord('200')).not.toBeNull()
    tabs.collapseToPane('main')
    expect(persistedRecord('200')).toBeNull()
  })

  it('收敛单屏后 key 被删：closeSplit 路径', () => {
    stubDesktopViewport()
    const tabs = useCenterTabs(ref<string | null>('300'))
    tabs.openSideTaskTab(31, 'A')
    tabs.splitPane('side:31', 'right')
    expect(persistedRecord('300')).not.toBeNull()
    tabs.closeSplit()
    expect(persistedRecord('300')).toBeNull()
  })

  it('跨会话隔离：会话 A 的记录不影响会话 B', () => {
    stubDesktopViewport()
    const tabsA = useCenterTabs(ref<string | null>('100'))
    tabsA.openSideTaskTab(11, 'A11')
    tabsA.splitPane('side:11', 'right')
    const tabsB = useCenterTabs(ref<string | null>('200'))
    tabsB.openSideTaskTab(21, 'B21')
    // B 从未分屏：不写 B 的 key，A 的记录也不被 B 的操作覆盖
    expect(persistedRecord('200')).toBeNull()
    expect(persistedRecord('100')).not.toBeNull()
  })

  it('删除会话时同步清理该会话的 Pane 归属记录（has() 判断之前）', () => {
    stubDesktopViewport()
    const tabs = useCenterTabs(ref<string | null>('100'))
    tabs.openSideTaskTab(11, 'A')
    tabs.splitPane('side:11', 'right')
    expect(persistedRecord('100')).not.toBeNull()
    // 模拟刷新后内存无 Tab 但 localStorage 有记录的场景：直接 removeSessionTabsFor
    removeSessionTabsFor('100')
    expect(persistedRecord('100')).toBeNull()
  })
})

describe('还原窗口抑制（§2 写点）', () => {
  it('窗口内多次非 syncOnly notify 不破坏待还原的双 Pane 记录', () => {
    // ① 正常期构造双 Pane 记录（模拟刷新前状态）
    stubDesktopViewport()
    const before = useCenterTabs(ref<string | null>('100'))
    before.openSideTaskTab(11, 'A')
    before.openSideTaskTab(12, 'B')
    before.splitPane('side:12', 'right')
    const snapshot = persistedRecord('100')
    expect(snapshot).not.toBeNull()

    // ② 模拟刷新：只清内存（resetCenterTabs；removeSessionTabsFor 会连 localStorage 一起清，
    // 把待还原记录也删掉，模拟不了刷新），进入还原窗口，重建 Tab 后命中 restoreActiveTab / openTraceTab
    resetCenterTabs()
    openPaneRestoreWindow('100')
    try {
      const after = useCenterTabs(ref<string | null>('100'))
      after.restoreSideTaskTabs('100', [
        { id: 11, title: 'A' },
        { id: 12, title: 'B' },
      ])
      // 命中持久化激活态 → 非 syncOnly notify（真实还原链上发生 3 次，这里覆盖一次即可）
      after.restoreActiveTab('100')
      after.openTraceTab('100', { stateKeySid: '100' })
      // 中途写点不得覆盖待还原记录
      expect(persistedRecord('100')).toEqual(snapshot)

      // ③ apply：双 Pane 归属与焦点按持久化记录还原（trace 是本链上重建出来的
      // 记录外 Tab，按实现保留在 main 中间态）
      expect(after.applyPersistedPanes('100')).toBe(true)
      expect(after.panes.value.map(p => p.id)).toEqual(['main', 'secondary'])
      expect(after.chatPaneId.value).toBe('main')
      expect(after.paneView('main').map(t => t.id)).toEqual(['chat', 'side:11', 'trace'])
      expect(after.paneView('secondary').map(t => t.id)).toEqual(['side:12'])
      expect(after.paneActiveTabId('secondary')).toBe('side:12')
      expect(after.activePaneId.value).toBe('secondary')
      // 记录保持（apply 后重写为过滤后的等价记录）
      expect(persistedRecord('100')?.panes.find(p => p.id === 'secondary')?.tabIds).toEqual(['side:12'])
    } finally {
      closePaneRestoreWindow('100')
    }
  })

  it('窗口按会话记：另一会话还原完成关窗不影响本会话的抑制（review-r1 I1）', () => {
    stubDesktopViewport()
    // 会话 100 构造双 Pane 记录，模拟其 loadSession 还原链在途
    const before = useCenterTabs(ref<string | null>('100'))
    before.openSideTaskTab(11, 'A')
    before.openSideTaskTab(12, 'B')
    before.splitPane('side:12', 'right')
    const snapshot = persistedRecord('100')
    expect(snapshot).not.toBeNull()

    resetCenterTabs()
    openPaneRestoreWindow('100')
    try {
      // 并发：会话 200 的还原链先完成并关自己的窗
      openPaneRestoreWindow('200')
      const tabsB = useCenterTabs(ref<string | null>('200'))
      tabsB.restoreSideTaskTabs('200', [{ id: 21, title: 'B21' }])
      tabsB.applyPersistedPanes('200')
      closePaneRestoreWindow('200')

      // 会话 100 的还原链此刻才走到中途写点：仍须被抑制（不能被 200 的关窗解除）
      const tabsA = useCenterTabs(ref<string | null>('100'))
      tabsA.restoreSideTaskTabs('100', [{ id: 11, title: 'A' }, { id: 12, title: 'B' }])
      tabsA.restoreActiveTab('100')
      expect(persistedRecord('100')).toEqual(snapshot)
    } finally {
      closePaneRestoreWindow('100')
    }
  })

  it('窗口内记录不被中途写点覆盖（含收敛中间态），apply 未命中记录时窗口关闭后恢复落盘', () => {
    stubDesktopViewport()
    // 无持久化记录：还原链上的 notify 在窗口内不写 key
    resetCenterTabs()
    openPaneRestoreWindow('100')
    try {
      const tabs = useCenterTabs(ref<string | null>('100'))
      tabs.restoreSideTaskTabs('100', [{ id: 11, title: 'A' }])
      tabs.restoreActiveTab('100')
      expect(persistedRecord('100')).toBeNull()
    } finally {
      closePaneRestoreWindow('100')
    }
    // 窗口关闭后正常落盘：单 Pane 中间态（secondary 无 Tab）→ 不留 key
    const tabs2 = useCenterTabs(ref<string | null>('100'))
    tabs2.activateTab('side:11')
    expect(persistedRecord('100')).toBeNull()
  })
})

describe('applyPersistedPanes（§3 还原）', () => {
  /** 预写持久化记录（模拟刷新前分屏），再模拟刷新后内存 + apply。 */
  function seedAndRestore(sid: string, record: NonNullable<ReturnType<typeof getPersistedCenterPanes>>, restoreTabs: (tabs: ReturnType<typeof useCenterTabs>) => void) {
    store.set(panesKey(sid), JSON.stringify(record))
    // 只清内存，保留预写记录（removeSessionTabsFor 会连 localStorage 一起清）
    resetCenterTabs()
    openPaneRestoreWindow('100')
    try {
      const tabs = useCenterTabs(ref<string | null>(sid))
      restoreTabs(tabs)
      const applied = tabs.applyPersistedPanes(sid)
      return { tabs, applied }
    } finally {
      closePaneRestoreWindow('100')
    }
  }

  function twoPaneRecord(overrides?: {
    mainTabIds?: string[]
    secondaryTabIds?: string[]
    chatPaneId?: 'main' | 'secondary'
    activePaneId?: 'main' | 'secondary'
    mainActive?: string
    secondaryActive?: string
  }) {
    const chatPaneId = overrides?.chatPaneId ?? 'main'
    return {
      v: 1 as const,
      panes: [
        { id: 'main' as const, tabIds: overrides?.mainTabIds ?? [], activeTabId: overrides?.mainActive ?? 'chat' },
        { id: 'secondary' as const, tabIds: overrides?.secondaryTabIds ?? [], activeTabId: overrides?.secondaryActive ?? 'chat' },
      ],
      chatPaneId,
      activePaneId: overrides?.activePaneId ?? 'main',
      ts: 0,
    }
  }

  it('无记录 → 返回 false，维持单屏', () => {
    stubDesktopViewport()
    const tabs = useCenterTabs(ref<string | null>('100'))
    tabs.restoreSideTaskTabs('100', [{ id: 11, title: 'A' }])
    expect(tabs.applyPersistedPanes('100')).toBe(false)
    expect(tabs.panes.value).toHaveLength(1)
  })

  it('窄视口跳过：拉宽后不自动恢复（§9.2 既有口径）', () => {
    stubDesktopViewport(700)
    const record = twoPaneRecord({ secondaryTabIds: ['side:12'], secondaryActive: 'side:12' })
    const { tabs, applied } = seedAndRestore('100', record, (t) => {
      t.restoreSideTaskTabs('100', [{ id: 12, title: 'B' }])
    })
    expect(applied).toBe(false)
    expect(tabs.panes.value).toHaveLength(1)
  })

  it('未重建的 id 剔除（closed 边路任务）：其余归属照常还原，激活悬空回退该屏首个 Tab', () => {
    stubDesktopViewport()
    const record = twoPaneRecord({
      mainTabIds: ['side:11'],
      secondaryTabIds: ['side:12', 'side:99'], // side:99 已被用户关闭，不重建
      secondaryActive: 'side:99',
      activePaneId: 'secondary',
    })
    const { tabs, applied } = seedAndRestore('100', record, (t) => {
      t.restoreSideTaskTabs('100', [
        { id: 11, title: 'A' },
        { id: 12, title: 'B' },
      ])
    })
    expect(applied).toBe(true)
    expect(tabs.panes.value.map(p => p.id)).toEqual(['main', 'secondary'])
    expect(tabs.paneView('main').map(t => t.id)).toEqual(['chat', 'side:11'])
    expect(tabs.paneView('secondary').map(t => t.id)).toEqual(['side:12'])
    // 持久化激活 side:99 未重建 → 回退本屏首个 Tab
    expect(tabs.paneActiveTabId('secondary')).toBe('side:12')
  })

  it('secondary 全部未重建且不拥有 chat → 收敛单屏并删 key', () => {
    stubDesktopViewport()
    const record = twoPaneRecord({
      mainTabIds: ['side:11'],
      secondaryTabIds: ['side:99'], // 已被用户关闭，不重建
      secondaryActive: 'side:99',
      activePaneId: 'secondary',
    })
    const { tabs, applied } = seedAndRestore('100', record, (t) => {
      t.restoreSideTaskTabs('100', [{ id: 11, title: 'A' }])
    })
    expect(applied).toBe(false)
    expect(tabs.panes.value).toHaveLength(1)
    expect(persistedRecord('100')).toBeNull()
    // 收敛单屏不丢 Tab
    expect(tabs.paneView('main').map(t => t.id)).toEqual(['chat', 'side:11'])
  })

  it('记录外的轨迹 Tab（还原链重建）保留 main，归属照常还原', () => {
    stubDesktopViewport()
    const record = twoPaneRecord({
      mainTabIds: ['side:11'],
      secondaryTabIds: ['side:12'],
      secondaryActive: 'side:12',
      activePaneId: 'secondary',
    })
    const { tabs, applied } = seedAndRestore('100', record, (t) => {
      t.restoreSideTaskTabs('100', [
        { id: 11, title: 'A' },
        { id: 12, title: 'B' },
      ])
      // 轨迹 Tab 不在持久化记录里（还原链经 restoreActiveTab/openTraceTab 重建），
      // 用 openTraceTab 直接重建，验证 apply 时保留在 main 中间态
      t.openTraceTab('100', { stateKeySid: '100' })
    })
    expect(applied).toBe(true)
    expect(tabs.paneView('main').map(t => t.id)).toEqual(['chat', 'side:11', 'trace'])
    expect(tabs.paneView('secondary').map(t => t.id)).toEqual(['side:12'])
    expect(tabs.activePaneId.value).toBe('secondary')
  })

  it('chat 归属 secondary（[side | chat] 分屏）完整还原', () => {
    stubDesktopViewport()
    const record = twoPaneRecord({
      mainTabIds: ['side:11'],
      secondaryTabIds: [],
      chatPaneId: 'secondary',
      activePaneId: 'secondary',
      secondaryActive: 'chat',
    })
    const { tabs, applied } = seedAndRestore('100', record, (t) => {
      t.restoreSideTaskTabs('100', [{ id: 11, title: 'A' }])
    })
    expect(applied).toBe(true)
    expect(tabs.chatPaneId.value).toBe('secondary')
    expect(tabs.paneView('secondary').map(t => t.id)).toEqual(['chat'])
    expect(tabs.paneView('main').map(t => t.id)).toEqual(['side:11'])
    // secondary 拥有 chat、tabIds 为空：不算空屏，不收敛
    expect(persistedRecord('100')?.chatPaneId).toBe('secondary')
  })

  it('文件 Tab 不参与还原：secondary 只含文件 Tab 时剔空收敛单屏（方案 §3 第 4 步优先）', () => {
    stubDesktopViewport()
    const record = twoPaneRecord({
      mainTabIds: ['side:11'],
      secondaryTabIds: ['file:/w/gone.ts'], // 文件 Tab 不重建
      secondaryActive: 'file:/w/gone.ts',
      activePaneId: 'secondary',
    })
    const { tabs, applied } = seedAndRestore('100', record, (t) => {
      t.restoreSideTaskTabs('100', [{ id: 11, title: 'A' }])
    })
    expect(applied).toBe(false)
    // secondary 剔除文件 Tab 后无 Tab 且不拥有 chat → 收敛单屏，[side | file] 类
    // 分屏刷新回单屏，与既有「文件类 Tab 刷新不重建」口径一致（方案 §0）。
    expect(tabs.panes.value).toHaveLength(1)
    expect(persistedRecord('100')).toBeNull()
    expect(tabs.paneView('main').map(t => t.id)).toEqual(['chat', 'side:11'])
  })

  it('main 空且不拥有 chat（[文件 | chat] 分屏刷新）→ 收敛单屏，不留永久空屏（review-r1 B1）', () => {
    stubDesktopViewport()
    // 刷新前：main 看文件、secondary 是 chat（高频布局）；刷新后文件 Tab 即丢，
    // main 剔空且不拥有 chat——必须收敛到 chatPane，不能留下空双屏并反复落盘
    const record = twoPaneRecord({
      mainTabIds: ['file:/w/gone.ts'],
      mainActive: 'file:/w/gone.ts',
      secondaryTabIds: [],
      chatPaneId: 'secondary',
      activePaneId: 'secondary',
      secondaryActive: 'chat',
    })
    const { tabs, applied } = seedAndRestore('100', record, (t) => {
      t.restoreSideTaskTabs('100', [])
    })
    expect(applied).toBe(false)
    expect(tabs.panes.value).toHaveLength(1)
    expect(tabs.panes.value[0].id).toBe('main')
    expect(tabs.chatPaneId.value).toBe('main')
    // 收敛后不残留空双屏记录（否则每次刷新都复现空屏）
    expect(persistedRecord('100')).toBeNull()
  })

  it('[文件 | chat] 分屏刷新收敛后 chat 恢复单屏可见（paneView 含 chat）', () => {
    stubDesktopViewport()
    const record = twoPaneRecord({
      mainTabIds: ['file:/w/gone.ts'],
      chatPaneId: 'secondary',
      activePaneId: 'secondary',
    })
    const { tabs, applied } = seedAndRestore('100', record, (t) => {
      t.restoreSideTaskTabs('100', [])
    })
    expect(applied).toBe(false)
    expect(tabs.paneView('main').map(t => t.id)).toEqual(['chat'])
  })

  it('坏记录（v=2）忽略：返回 false 维持单屏', () => {
    stubDesktopViewport()
    const record = twoPaneRecord({ secondaryTabIds: ['side:12'] })
    const bad = { ...record, v: 2 as unknown as 1 }
    store.set(panesKey('100'), JSON.stringify(bad))
    // 只清内存，保留预写的坏记录（removeSessionTabsFor 会连 localStorage 一起清）
    resetCenterTabs()
    openPaneRestoreWindow('100')
    try {
      const tabs = useCenterTabs(ref<string | null>('100'))
      tabs.restoreSideTaskTabs('100', [{ id: 12, title: 'B' }])
      expect(tabs.applyPersistedPanes('100')).toBe(false)
      expect(tabs.panes.value).toHaveLength(1)
    } finally {
      closePaneRestoreWindow('100')
    }
  })
})
