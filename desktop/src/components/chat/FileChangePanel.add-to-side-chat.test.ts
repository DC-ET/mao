// @vitest-environment jsdom
// 文件变更右键「添加到边路聊天」：菜单项出现，点击后把该文件路径交给 TaskView 入口。
import { createApp, h, nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ElementPlus from 'element-plus'

const setActivePane = vi.fn()
vi.mock('../../composables/useCenterTabs', () => ({
  useCenterTabs: () => ({ openDiffTab: vi.fn(), setActivePane }),
}))
vi.mock('../../api', () => ({ api: { get: vi.fn() } }))
vi.mock('../common/DownloadLinkDialog.vue', () => ({ default: { render: () => null } }))

import { useSessionStore } from '../../stores/session'
import FileChangePanel from './FileChangePanel.vue'
import type { FileChange } from '../../types/chat'

async function flush(times = 4): Promise<void> {
  for (let i = 0; i < times; i++) {
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

const change: FileChange = {
  path: 'docs/plan/page.md',
  type: 'MODIFIED',
  linesAdded: 10,
  linesDeleted: 6,
  diffMode: 'SNAPSHOT',
}

describe('FileChangePanel 添加到边路聊天', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.innerHTML = ''
    setActivePinia(createPinia())
    const store = useSessionStore()
    store.updateSession('1', { executionMode: 'CLOUD', workspace: '/workspace', status: 'ACTIVE' } as never)
    store.setActiveSession('1')
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('右键菜单含「添加到边路聊天」，点击后带上该文件路径', async () => {
    const addFileToSideChat = vi.fn()
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(FileChangePanel as never, { changes: [change], sessionId: '1' } as never),
    })
    app.use(ElementPlus)
    app.provide('centerPaneId', 'primary')
    app.provide('addFileToSideChat', addFileToSideChat)
    app.config.warnHandler = () => {}
    app.mount(host)
    await flush()

    const item = host.querySelector('.file-change-item') as HTMLElement
    item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 }))
    await flush()

    const menuItem = [...document.querySelectorAll('.git-context-menu .context-menu-item')]
      .find(el => el.textContent?.includes('添加到边路聊天')) as HTMLElement | undefined
    expect(menuItem).toBeTruthy()
    menuItem!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flush()

    expect(setActivePane).toHaveBeenCalledWith('primary')
    expect(addFileToSideChat).toHaveBeenCalledWith('docs/plan/page.md')
    app.unmount()
  })
})
