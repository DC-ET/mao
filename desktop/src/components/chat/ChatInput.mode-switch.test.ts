/**
 * @vitest-environment jsdom
 */
// 本地模式切换不再被「暂无可用设备」拦截：设备面板会列出已登记设备及其在线 / 离线状态。
import { createApp, h, nextTick } from 'vue'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('element-plus', () => ({
  ElMessage: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}))

vi.mock('./QuickCommandPanel.vue', () => ({ default: { name: 'QuickCommandPanel', render: () => null } }))
vi.mock('./FileReferencePanel.vue', () => ({ default: { name: 'FileReferencePanel', render: () => null } }))
vi.mock('./ChatNewTaskConfigBar.vue', () => ({
  default: {
    name: 'ChatNewTaskConfigBar',
    props: ['handleModeChange'],
    render(this: { handleModeChange: (mode: string) => void }) {
      return h('button', {
        type: 'button',
        class: 'mode-switch-local',
        onClick: () => this.handleModeChange('LOCAL'),
      }, '本地')
    },
  },
}))
vi.mock('./ChatPendingFileList.vue', () => ({ default: { name: 'ChatPendingFileList', render: () => null } }))
vi.mock('./ChatInputToolbar.vue', () => ({ default: { name: 'ChatInputToolbar', render: () => null } }))
vi.mock('./ChatMobileConfigRow.vue', () => ({ default: { name: 'ChatMobileConfigRow', render: () => null } }))
vi.mock('./ImageAnnotatorDialog.vue', () => ({ default: { name: 'ImageAnnotatorDialog', render: () => null } }))

import ChatInput from './ChatInput.vue'
import { useSessionStore } from '../../stores/session'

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

describe('ChatInput 本地模式切换', () => {
  let pinia: Pinia

  beforeEach(() => {
    pinia = createPinia()
    setActivePinia(pinia)
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('没有可远程新建的设备时也允许切到本地模式（设备面板展示在线 / 离线状态）', async () => {
    installDomShims()
    const store = useSessionStore()
    expect(store.canCreateLocalDevices()).toHaveLength(0)

    const onUpdate = vi.fn()
    const el = document.createElement('div')
    document.body.appendChild(el)
    const app = createApp({
      render: () => h(ChatInput, {
        draftKey: 'new-task:mode-switch',
        isNewTask: true,
        layout: 'docked',
        executionMode: 'CLOUD',
        'onUpdate:executionMode': onUpdate,
      }),
    })
    app.use(pinia)
    app.config.warnHandler = () => {}
    app.mount(el)
    await nextTick()

    document.querySelector<HTMLButtonElement>('.mode-switch-local')!.click()
    await nextTick()
    expect(onUpdate).toHaveBeenCalledWith('LOCAL')
    app.unmount()
  })
})
