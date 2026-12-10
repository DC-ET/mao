// @vitest-environment jsdom
// MainChatPane 的 hostPhase 镜像回归：hostPhase 只允许在「本 Pane 是焦点」时采纳，
// 否则焦点 Pane 的 phase 会经宿主镜像写进后台 Pane 的 panePhase，
// 用户切焦点后 TaskView 的 currentPhase 取到被污染的 paneChatPhases[paneId]。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, inject, nextTick, reactive, ref, watch } from 'vue'
import type { Ref } from 'vue'
import type { TaskPhase } from '../../stores/session'
import type { CenterPaneId } from '../../types/file-browser'

type PhaseRef = Ref<TaskPhase>
const chatPanelPhaseRefs: PhaseRef[] = []

vi.mock('./ChatPanel.vue', () => ({
  default: defineComponent({
    name: 'ChatPanelStub',
    setup() {
      const phase = inject<PhaseRef>('currentPhase')!
      chatPanelPhaseRefs.push(phase)
      return () => h('div', 'chat-stub')
    },
  }),
}))

import MainChatPane from './MainChatPane.vue'

/** 复刻 TaskView.vue 的 pane 聊天宿主逻辑（reportPanePhase + activePaneId 镜像 watch，504-518 行） */
function createHost() {
  const currentPhase = ref<TaskPhase>('IDLE')
  const activePaneId = ref<CenterPaneId>('main')
  const paneChatPhases = reactive<Record<CenterPaneId, TaskPhase>>({ main: 'IDLE', secondary: 'IDLE' })
  function reportPhase(paneId: CenterPaneId, phase: TaskPhase) {
    paneChatPhases[paneId] = phase
    if (activePaneId.value === paneId) currentPhase.value = phase
  }
  watch(activePaneId, (paneId) => {
    currentPhase.value = paneChatPhases[paneId] ?? 'IDLE'
  })
  const registry = { reportPhase, registerHandles: vi.fn(), isFocused: (paneId: CenterPaneId) => activePaneId.value === paneId }
  return { currentPhase, activePaneId, paneChatPhases, registry }
}

function mountPane(host: ReturnType<typeof createHost>, paneId: CenterPaneId) {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const app = createApp({ render: () => h(MainChatPane, { paneId }) })
  app.provide('paneChatRegistry', host.registry)
  app.provide('currentPhase', host.currentPhase)
  app.provide('registerChatInput', vi.fn())
  app.provide('unregisterChatInput', vi.fn())
  app.mount(el)
  return () => { app.unmount(); el.remove() }
}

describe('MainChatPane hostPhase 只由焦点 Pane 采纳', () => {
  beforeEach(() => { chatPanelPhaseRefs.length = 0 })

  it('焦点 Pane 流式时，后台 Pane 的 phase 不得被宿主镜像污染（切焦点后检查器应显示后台 Pane 自身状态）', async () => {
    const host = createHost()
    const unmountMain = mountPane(host, 'main')
    const unmountSecondary = mountPane(host, 'secondary')
    await nextTick()

    // 主 Pane（焦点）的 ChatPanel 进入 RUNNING：写 MainChatPane provide 的 pane 私有 currentPhase
    chatPanelPhaseRefs[0].value = 'RUNNING'
    await nextTick()
    expect(host.paneChatPhases.main).toBe('RUNNING')

    // 后台 Pane 的 ChatPanel 什么都没写（其会话空闲），paneChatPhases.secondary 应保持 IDLE
    expect(host.paneChatPhases.secondary).toBe('IDLE')

    // 用户切焦点到 secondary：检查器 phase 应为 IDLE（secondary 会话实际空闲）
    host.activePaneId.value = 'secondary'
    await nextTick()
    expect(host.currentPhase.value).toBe('IDLE')

    unmountMain()
    unmountSecondary()
  })
})
