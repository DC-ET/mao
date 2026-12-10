// @vitest-environment jsdom
// 第 2 轮代码审查验证用例（docs/code-review 2026-12-09-round2 报告配套）：
// 每个 it 复现第 1 轮修复引入的新回归，当前应失败；修复后转绿可转正为回归用例。
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createApp, defineComponent, h, nextTick } from 'vue'

vi.mock('../../composables/useStreamWS', () => ({
  useStreamWS: () => ({
    subscribe: vi.fn(async () => true),
    unsubscribe: vi.fn(async () => true),
    retryExecution: vi.fn(async () => true),
    sendAskUserQuestionsResult: vi.fn(async () => true),
  }),
}))

vi.mock('../../composables/useChat', () => ({
  useToolApprovals: () => ({
    pendingApprovals: { value: [] },
    confirmApproval: vi.fn(async () => undefined),
  }),
}))

vi.mock('../../api', () => ({
  api: {
    get: vi.fn(async () => ({ data: {} })),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}))

// vi.mock 工厂被提升到文件顶部：stub 必须内联定义，不能引用外部顶层变量
vi.mock('./ChatRoundList.vue', () => ({
  default: defineComponent({ name: 'ChatRoundListStub', props: { messages: Array, sending: Boolean, sessionId: String, compactionEvents: Array, progressNotes: Array }, emits: ['add-to-command'], render: () => h('div') }),
}))
vi.mock('./QuestionPanel.vue', () => ({
  default: defineComponent({ name: 'QuestionPanelStub', props: { items: Array }, emits: ['submit'], render: () => h('div') }),
}))
vi.mock('./ApprovalStack.vue', () => ({
  default: defineComponent({ name: 'ApprovalStackStub', props: { items: Array }, emits: ['confirm'], render: () => h('div') }),
}))
vi.mock('./ExecutionErrorBanner.vue', () => ({
  default: defineComponent({ name: 'ExecutionErrorBannerStub', props: { message: String, canRetry: Boolean, sessionId: String }, emits: ['retry'], render: () => h('div') }),
}))
vi.mock('../command/CommandEditDialog.vue', () => ({
  default: defineComponent({ name: 'CommandEditDialogStub', setup(_, { expose }) { expose({ open: () => {} }) }, render: () => h('div') }),
}))

const makeStub = (name: string) => defineComponent({
  name,
  props: { items: { type: Array, default: () => [] }, message: String, canRetry: Boolean, sessionId: String, messages: Array, sending: Boolean, compactionEvents: Array, progressNotes: Array },
  emits: ['confirm', 'retry', 'submit', 'add-to-command'],
  setup(_, { expose }) { expose({ open: () => {} }) },
  render: () => h('div'),
})
void makeStub

import SubagentChatPanel from './SubagentChatPanel.vue'
import { setTabSending, useCenterTabs } from '../../composables/useCenterTabs'
import { useSessionStore } from '../../stores/session'
import { readCenterSplitLayout } from '../../utils/center-split-layout'

const store = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
})

function mountSubagentPanel(childSessionId: number) {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const app = createApp({ render: () => h(SubagentChatPanel, { childSessionId, agentType: 'explorer' }) })
  app.mount(el)
  return () => { app.unmount(); el.remove() }
}

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
})

afterEach(() => {
  // 注册表是模块级单例：逐用例清场（仅清本文件用到的 key）
  for (const key of ['chat', 'subagent:77', 'subagent:78']) setTabSending(key, false)
})

describe('第 2 轮验证：BUG-N1 子代理面板挂载即 RUNNING 时 D19 未登记', () => {
  it('挂载时子代理会话已在 RUNNING：注册表必须立即登记（打开 Tab 即应禁移），不能等第一次 phase 变化', async () => {
    const sessionStore = useSessionStore()
    // 用户打开 Tab 前子代理就已在执行（最常见场景：主会话正在跑）
    sessionStore.updateSessionPhase('77', 'RUNNING')

    const unmount = mountSubagentPanel(77)
    await nextTick()

    const { ref } = await import('vue')
    const inst = useCenterTabs(ref<string | null>('1'))
    await nextTick()

    // D19 契约：注册表非空（hasSendingTab）→ 分屏入口/边缘落点禁用
    expect(inst.hasSendingTab.value).toBe(true)

    unmount()
  })
})

describe('第 2 轮验证：BUG-N2 子代理面板卸载不清 D19 登记会永久锁死分屏', () => {
  it('挂载后进入 RUNNING 再卸载（此时仍 RUNNING）：注册表必须清空，否则全局分屏永久禁用', async () => {
    const sessionStore = useSessionStore()
    const sid = (await import('vue')).ref<string | null>('1')
    const inst = useCenterTabs(sid)

    const unmount = mountSubagentPanel(78)
    await nextTick()
    sessionStore.updateSessionPhase('78', 'RUNNING')
    await nextTick()
    expect(inst.hasSendingTab.value).toBe(true)

    // 关闭 Tab / 切走会话 → 面板卸载；会话可能仍是 RUNNING（如后台继续跑后被关）
    unmount()
    await nextTick()
    expect(inst.hasSendingTab.value).toBe(false)
  })

  it('卸载后再出现迟到 phase 写回 RUNNING（REST 竞态）：不得重新登记，否则全局分屏永久锁死', async () => {
    const sessionStore = useSessionStore()
    const sid = (await import('vue')).ref<string | null>('1')
    const inst = useCenterTabs(sid)

    const unmount = mountSubagentPanel(78)
    await nextTick()
    sessionStore.updateSessionPhase('78', 'RUNNING')
    await nextTick()
    expect(inst.hasSendingTab.value).toBe(true)

    unmount()
    await nextTick()
    expect(inst.hasSendingTab.value).toBe(false)

    // KeepAlive deactivate 期间 watcher 仍活跃：卸载后迟到一次 sending 变化
    //（如 REST 快照把 phase 写回 RUNNING）——disposed 守卫必须拦住这次登记
    sessionStore.updateSessionPhase('78', 'IDLE')
    await nextTick()
    sessionStore.updateSessionPhase('78', 'RUNNING')
    await nextTick()
    expect(inst.hasSendingTab.value).toBe(false)
  })
})

describe('第 2 轮验证：BUG-N3 会话切换把分屏偏好覆盖回工厂默认', () => {
  it('会话 A 拆分并调好 0.65 → 切到从未分屏的会话 B：已保存偏好不得被 B 的初始值(horizontal/0.5)覆盖', async () => {
    const sid = (await import('vue')).ref<string | null>('100')
    const tabs = useCenterTabs(sid)
    tabs.openFileTab('/w/a.ts', 'a.ts')
    expect(tabs.splitPane('file:/w/a.ts', 'bottom')).toBe(true)
    tabs.setSplitRatio(0.65)
    expect(readCenterSplitLayout()).toMatchObject({ orientation: 'vertical', ratio: 0.65 })

    // 切到另一个会话（无任何 Tab，工厂初始态 horizontal/0.5）
    sid.value = '200'
    await nextTick()
    await nextTick()

    // D14 契约：偏好 = 用户上次设置值；当前实现被 B 的工厂值覆盖 → 下次 splitPane 回到 0.5
    expect(readCenterSplitLayout()).toMatchObject({ orientation: 'vertical', ratio: 0.65 })
  })
})
