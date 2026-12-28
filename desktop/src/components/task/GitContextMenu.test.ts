// @vitest-environment jsdom
import { createApp, h, nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import GitContextMenu from './GitContextMenu.vue'

function mountMenu(props: Record<string, unknown> = {}) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const onAddToSideChat = vi.fn()
  const onStage = vi.fn()
  const app = createApp({
    render: () => h(GitContextMenu as never, {
      visible: true,
      x: 10,
      y: 10,
      showDownloadActions: true,
      ...props,
      onAddToSideChat,
      onStage,
    } as never),
  })
  app.config.warnHandler = () => {}
  app.mount(host)
  return { app, onAddToSideChat, onStage }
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

const menuLabels = () =>
  [...document.querySelectorAll('.git-context-menu .context-menu-item span')].map(el => el.textContent)

describe('GitContextMenu 暂存 / 取消暂存', () => {
  it('不传 stageAction：不展示暂存项（文件变更面板等调用方不受影响）', async () => {
    const { app } = mountMenu()
    await nextTick()
    expect(menuLabels()).not.toContain('暂存此改动')
    expect(menuLabels()).not.toContain('取消暂存此改动')
    app.unmount()
  })

  it('stageAction=stage：展示「暂存此改动」，点击发出 stage', async () => {
    const { app, onStage } = mountMenu({ stageAction: 'stage' })
    await nextTick()
    expect(menuLabels()).toContain('暂存此改动')
    const item = [...document.querySelectorAll('.git-context-menu .context-menu-item')]
      .find(el => el.textContent?.includes('暂存此改动')) as HTMLElement | undefined
    expect(item).toBeTruthy()
    item!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(onStage).toHaveBeenCalledTimes(1)
    app.unmount()
  })

  it('stageAction=unstage：文案为「取消暂存此改动」，目录用传入的目录文案', async () => {
    const { app } = mountMenu({ stageAction: 'unstage' })
    await nextTick()
    expect(menuLabels()).toContain('取消暂存此改动')
    app.unmount()

    const dir = mountMenu({ stageAction: 'unstage', stageLabel: '取消暂存此目录的更改' })
    await nextTick()
    expect(menuLabels()).toContain('取消暂存此目录的更改')
    const item = [...document.querySelectorAll('.git-context-menu .context-menu-item')]
      .find(el => el.textContent?.includes('取消暂存此目录的更改')) as HTMLElement | undefined
    item!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(dir.onStage).toHaveBeenCalledTimes(1)
    dir.app.unmount()
  })
})
