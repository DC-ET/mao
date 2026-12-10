// @vitest-environment jsdom
/**
 * 分享会话弹窗必须挂到 body，否则会被侧边栏的 fixed 包含块 + overflow:hidden
 * 裁成「嵌在侧栏里、显示不全」的样子（el-dialog 的 overlay 是 position:fixed）。
 * 宽度用视口相对值，避免窄视口（安卓 / 窄窗）下 480px 溢出屏幕。
 *
 * 原先断言源码里有没有 `append-to-body` 字样，改成挂真实组件看 DOM 实际落在哪里。
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import ElementPlus from 'element-plus'

vi.mock('../../api', () => ({
  getSessionShare: vi.fn(async () => null),
  createSessionShare: vi.fn(),
  refreshSessionShare: vi.fn(),
  revokeSessionShare: vi.fn(),
}))

import ShareDialog from './ShareDialog.vue'

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeAll(() => {
  ;(globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver ??= ResizeObserverStub
  ;(globalThis as unknown as { requestAnimationFrame?: unknown }).requestAnimationFrame ??=
    ((cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 16) as unknown as number)
  ;(globalThis as unknown as { cancelAnimationFrame?: unknown }).cancelAnimationFrame ??=
    ((id: number) => clearTimeout(id))
})

beforeEach(() => {
  document.body.innerHTML = ''
})

async function mountDialog(): Promise<{ host: HTMLElement; unmount: () => void }> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({ render: () => h(ShareDialog, { modelValue: true, sessionId: '42' }) })
  app.use(ElementPlus)
  app.mount(host)
  await nextTick()
  await new Promise((r) => setTimeout(r, 0))
  await nextTick()
  return { host, unmount: () => app.unmount() }
}

describe('ShareDialog 弹窗定位', () => {
  it('弹窗 DOM 挂在 body 下，不留在宿主容器内（避免被侧栏包含块裁切）', async () => {
    const { host, unmount } = await mountDialog()
    const dialog = document.body.querySelector('.share-dialog')
    expect(dialog, '未渲染 .share-dialog').not.toBeNull()
    expect(host.contains(dialog!)).toBe(false)
    unmount()
  })

  it('宽度随视口收缩，不是固定 480px', async () => {
    const { unmount } = await mountDialog()
    const dialog = document.body.querySelector('.share-dialog') as HTMLElement
    const style = dialog.getAttribute('style') ?? ''
    expect(style).toContain('100vw')
    // 允许 min(480px, calc(100vw - 32px)) 这种带上限的自适应，不允许裸的固定宽度
    expect(style).not.toMatch(/--el-dialog-width:\s*480px/)
    unmount()
  })
})
