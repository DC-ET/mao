// @vitest-environment jsdom
import { createApp, h, nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import GitContextMenu from './GitContextMenu.vue'

function mountMenu(props: Record<string, unknown> = {}) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const onAddToSideChat = vi.fn()
  const app = createApp({
    render: () => h(GitContextMenu as never, {
      visible: true,
      x: 10,
      y: 10,
      showDownloadActions: true,
      ...props,
      onAddToSideChat,
    } as never),
  })
  app.config.warnHandler = () => {}
  app.mount(host)
  return { app, onAddToSideChat }
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('GitContextMenu 添加到边路聊天', () => {
  it('默认不展示「添加到边路聊天」', async () => {
    const { app } = mountMenu()
    await nextTick()
    const labels = [...document.querySelectorAll('.git-context-menu .context-menu-item span')]
      .map(el => el.textContent)
    expect(labels).toContain('添加到聊天')
    expect(labels).not.toContain('添加到边路聊天')
    app.unmount()
  })

  it('文件变更面板打开时展示该项，点击后发出 add-to-side-chat', async () => {
    const { app, onAddToSideChat } = mountMenu({ showAddToSideChat: true })
    await nextTick()
    const item = [...document.querySelectorAll('.git-context-menu .context-menu-item')]
      .find(el => el.textContent?.includes('添加到边路聊天')) as HTMLElement | undefined
    expect(item).toBeTruthy()
    item!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(onAddToSideChat).toHaveBeenCalledTimes(1)
    app.unmount()
  })
})
