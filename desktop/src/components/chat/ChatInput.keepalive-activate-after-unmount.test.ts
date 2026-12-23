/**
 * @vitest-environment jsdom
 */
// 回归：点「新会话」时控制台 TypeError: Cannot read properties of null (reading 'commands')。
// 触发链：MainChatPane 被 CenterTab 区 KeepAlive 缓存；点「新会话」同一轮里面板被重新激活
// （Vue 把 KeepAlive 激活钩子推到 post-flush）且新建态切换把底部 ChatInput 卸载（useEditor
// destroy() 置空 commandManager、schema）。旧实例的激活钩子晚于卸载清理到达时仍会执行，
// restoreDraft 读 `editor.value.commands` 命中已销毁编辑器 → getter 里 `this.commandManager.commands` 抛错。
// 修复：ChatInput 统一走 liveEditor()（schema 存活判据）才碰编辑器。
import { createApp, defineComponent, h, inject, KeepAlive, nextTick, provide, ref, type Ref } from 'vue'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('element-plus', () => ({
  ElMessage: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}))

vi.mock('./QuickCommandPanel.vue', () => ({ default: { name: 'QuickCommandPanel', render: () => null } }))
vi.mock('./FileReferencePanel.vue', () => ({ default: { name: 'FileReferencePanel', render: () => null } }))
vi.mock('./ChatNewTaskConfigBar.vue', () => ({ default: { name: 'ChatNewTaskConfigBar', render: () => null } }))
vi.mock('./ChatPendingFileList.vue', () => ({ default: { name: 'ChatPendingFileList', render: () => null } }))
vi.mock('./ChatInputToolbar.vue', () => ({ default: { name: 'ChatInputToolbar', render: () => null } }))
vi.mock('./ChatMobileConfigRow.vue', () => ({ default: { name: 'ChatMobileConfigRow', render: () => null } }))
vi.mock('./ImageAnnotatorDialog.vue', () => ({ default: { name: 'ImageAnnotatorDialog', render: () => null } }))

import ChatInput from './ChatInput.vue'

function installDomShims() {
  if (typeof window.matchMedia !== 'function') {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia
  }
  if (typeof document.elementFromPoint !== 'function') {
    document.elementFromPoint = () => null
  }
}

/** ChatPanel 等价结构：新建态在「居中 / 底部」两个 ChatInput 间 v-if 切换（拆成两个实例） */
const FakeChatPanel = defineComponent({
  name: 'FakeChatPanel',
  setup() {
    const isNewTaskMode = inject<Ref<boolean>>('isNewTaskMode')!
    return () => isNewTaskMode.value
      ? h(ChatInput, { key: 'center', layout: 'centered', draftKey: 'new', isNewTask: true })
      : h(ChatInput, { key: 'bottom', draftKey: 's:1' })
  },
})

const FakePane = defineComponent({
  name: 'FakePane',
  setup: () => () => h(FakeChatPanel),
})

const OtherTab = defineComponent({
  name: 'OtherTab',
  setup: () => () => h('div', 'other-tab'),
})

function mountHost(pinia: Pinia) {
  installDomShims()
  const el = document.createElement('div')
  document.body.appendChild(el)
  const showChat = ref(true)
  const isNewTaskMode = ref(false)
  const errors: unknown[] = []
  const app = createApp({
    setup() {
      provide('isNewTaskMode', isNewTaskMode)
      return () => h(KeepAlive, null, {
        default: () => showChat.value
          ? h(FakePane, { key: 'chat:0' })
          : h(OtherTab, { key: 'other' }),
      })
    },
  })
  app.use(pinia)
  app.config.errorHandler = (err) => { errors.push(err) }
  app.mount(el)
  return {
    showChat,
    isNewTaskMode,
    errors,
    destroy() {
      app.unmount()
      el.remove()
    },
  }
}

describe('KeepAlive 激活钩子晚于卸载清理：不得对已销毁编辑器读 commands', () => {
  let pinia: Pinia

  beforeEach(() => {
    pinia = createPinia()
    setActivePinia(pinia)
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('停用面板 → 同轮激活 + 新建态切换 ChatInput，不抛错', async () => {
    const host = mountHost(pinia)
    // 底部 ChatInput 首挂（onActivated 首触发只置 activatedOnce）
    await nextTick()
    await nextTick()

    // 切到其他中心 Tab：面板停用
    host.showChat.value = false
    await nextTick()
    await nextTick()

    // 点「新会话」：同轮里面板重新激活 + 新建态把底部 ChatInput 换成居中实例
    host.isNewTaskMode.value = true
    host.showChat.value = true
    await nextTick()
    await nextTick()
    await nextTick()

    expect(host.errors).toEqual([])
    host.destroy()
  })
})
