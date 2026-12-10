// 第 3 轮审查验证用例（round3 报告配套）：第 2 轮修复（N1/N2/N3）的正向闭环核验。
// 全部为「修复后应通过」的正向断言——通过即证明修复闭环成立、无新回归；若有失败则说明存在新 bug。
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
})

const { useCenterTabs, removeSessionTabsFor } = await import('./useCenterTabs')
const { readCenterSplitLayout } = await import('../utils/center-split-layout')

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  for (const sid of ['100', '200', '300']) removeSessionTabsFor(sid)
})

describe('第 3 轮验证：BUG-N3 修复后的持久化正向闭环', () => {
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

describe('第 3 轮验证：登记闭环（原 D19 注册表已删除，2026-12-10 流式禁移放开）', () => {
  it('流式禁移已放开：移动流式边路 Tab 不再被拒绝（防 D19 回归）', () => {
    const tabs = useCenterTabs(ref<string | null>('1'))
    tabs.openSideTaskTab(55, 'A')
    tabs.openFileTab('/w/x.ts', 'x.ts')
    tabs.splitPane('chat', 'right')
    expect(tabs.moveTabToPane({ tabId: 'side:55', fromPaneId: 'main', toPaneId: 'secondary' })).toBe(true)
  })
})
