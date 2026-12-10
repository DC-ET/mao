// @vitest-environment jsdom
/**
 * 投递卡片（统一发送媒体方案 2026-11-18 D6/§7.1；活引用 2026-11-20 §5.2）：
 * 图片进预览网格，文件渲染为「点击主区进中心文件预览 Tab + 右侧独立下载按钮」的结构化卡片。
 *
 * 原先用 @vue/compiler-sfc 断言模板 AST，改成真挂载：断言 DOM 结构、aria 名称与点击派发，
 * 模板改写/重构只要行为不变就不会误报。
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import ElementPlus from 'element-plus'

const downloadDeliveryUrl = vi.fn(async (_url: string, _name: string, _opt?: unknown) => ({ ok: true as const }))
vi.mock('../../composables/workspace-file-provider', () => ({
  downloadDeliveryUrl: (...args: unknown[]) => downloadDeliveryUrl(...(args as [string, string, unknown?])),
}))

import ChatDeliveryBar from './ChatDeliveryBar.vue'
import type { SendDelivery } from '../../types/chat'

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
  downloadDeliveryUrl.mockClear()
})

const image: SendDelivery = {
  kind: 'image',
  ref: { type: 'send-file', id: 'img-1' },
  filename: 'shot.png',
  mime: 'image/png',
}
const pdf: SendDelivery = {
  kind: 'file',
  ref: { type: 'send-file', id: 'f-1' },
  filename: 'report.pdf',
  mime: 'application/pdf',
  bytes: 2048,
}
const legacyFile: SendDelivery = {
  kind: 'file',
  url: 'https://mao.example/uploads/a.txt',
  filename: 'a.txt',
  bytes: 12,
}

async function mount(
  deliveries: SendDelivery[],
  provide?: Record<string, unknown>,
): Promise<{ host: HTMLElement; unmount: () => void }> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({ render: () => h(ChatDeliveryBar, { deliveries }) })
  app.use(ElementPlus)
  app.config.warnHandler = () => {}
  for (const [key, value] of Object.entries(provide ?? {})) app.provide(key, value)
  app.mount(host)
  // el-image 的 img 节点在下一个 tick 才落位
  await nextTick()
  await nextTick()
  return { host, unmount: () => app.unmount() }
}

describe('ChatDeliveryBar 预览 / 下载双动作卡片', () => {
  it('无投递时不渲染', async () => {
    const { host, unmount } = await mount([])
    expect(host.querySelector('.chat-delivery-bar')).toBeNull()
    unmount()
  })

  it('图片进 el-image 预览网格，src 走带鉴权的取数地址', async () => {
    const { host, unmount } = await mount([image])
    const img = host.querySelector('.delivery-image img') as HTMLImageElement
    expect(img).not.toBeNull()
    expect(img.getAttribute('src')).toContain('send-download')
    expect(img.getAttribute('src')).toContain('img-1')
    unmount()
  })

  it('文件卡片：主区与下载按钮并列，主区内不嵌 button', async () => {
    const { host, unmount } = await mount([pdf])
    const card = host.querySelector('.delivery-file') as HTMLElement
    expect(card).not.toBeNull()
    const main = card.querySelector('button.delivery-file-main') as HTMLButtonElement
    const dl = card.querySelector('button.delivery-file-download') as HTMLButtonElement
    expect(main).not.toBeNull()
    expect(dl).not.toBeNull()
    expect(main.querySelectorAll('button')).toHaveLength(0)
    unmount()
  })

  it('主区展示文件名 / 类型 / 大小，并有可访问名称', async () => {
    const { host, unmount } = await mount([pdf])
    const main = host.querySelector('button.delivery-file-main') as HTMLElement
    expect(main.querySelector('.delivery-file-name')!.textContent).toContain('report.pdf')
    expect(main.querySelector('.delivery-file-kind')!.textContent!.length).toBeGreaterThan(0)
    expect(main.querySelector('.delivery-file-size')!.textContent).toContain('KB')
    expect(main.getAttribute('aria-label')).toContain('report.pdf')
    unmount()
  })

  it('注入 openDeliveryFile 时点击主区进中心预览 Tab，不触发下载', async () => {
    const openDeliveryFile = vi.fn()
    const { host, unmount } = await mount([pdf], { openDeliveryFile })
    ;(host.querySelector('button.delivery-file-main') as HTMLButtonElement).click()
    await nextTick()
    expect(openDeliveryFile).toHaveBeenCalledWith(pdf)
    expect(downloadDeliveryUrl).not.toHaveBeenCalled()
    unmount()
  })

  it('无注入（只读分享页）时点击主区回落为下载', async () => {
    const { host, unmount } = await mount([legacyFile])
    ;(host.querySelector('button.delivery-file-main') as HTMLButtonElement).click()
    await nextTick()
    expect(downloadDeliveryUrl).toHaveBeenCalledTimes(1)
    unmount()
  })

  it('下载按钮单独触发下载，不打开预览', async () => {
    const openDeliveryFile = vi.fn()
    const { host, unmount } = await mount([pdf], { openDeliveryFile })
    ;(host.querySelector('button.delivery-file-download') as HTMLButtonElement).click()
    await nextTick()
    await nextTick()
    expect(downloadDeliveryUrl).toHaveBeenCalledTimes(1)
    expect(openDeliveryFile).not.toHaveBeenCalled()
    unmount()
  })

  it('下载中重复点击只发一次请求（按投递身份键去重）', async () => {
    let release: (v: { ok: true }) => void = () => {}
    downloadDeliveryUrl.mockImplementationOnce(
      () => new Promise((resolve) => { release = resolve as never }) as never,
    )
    const { host, unmount } = await mount([pdf])
    const dl = host.querySelector('button.delivery-file-download') as HTMLButtonElement
    dl.click()
    dl.click()
    await nextTick()
    expect(downloadDeliveryUrl).toHaveBeenCalledTimes(1)
    release({ ok: true })
    unmount()
  })
})
