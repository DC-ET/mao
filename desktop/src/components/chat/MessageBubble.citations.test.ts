// @vitest-environment jsdom
/**
 * 回复引用溯源（技术方案 2026-10-12）：
 * (1) 来源区渲染在正文之后、文件变更面板之前；(2) 条目带 data-cite-item 锚点与点击外跳；
 * (3) 复制消息时剥掉 [^n^] 标记；(4) 外跳走统一 openExternalUrl（安卓壳 window.open 无响应）。
 *
 * 原先用 SFC AST 断言模板结构，改成真挂载：断言真实 DOM 顺序与点击效果。
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'

const openExternalUrl = vi.fn()
const copyText = vi.fn<(text: string) => Promise<boolean>>(async () => true)

vi.mock('../../utils/capacitor', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, openExternalUrl: (...args: unknown[]) => openExternalUrl(...args), isAndroidCapacitor: () => false }
})
vi.mock('../../utils/clipboard', () => ({ copyText: (text: string) => copyText(text) }))
vi.mock('../../utils/theme', () => ({ useTheme: () => ({ isDark: ref(false) }) }))
vi.mock('../../utils/monaco-colorize', () => ({ colorizeCode: vi.fn(async (t: string) => t) }))

import MessageBubble from './MessageBubble.vue'
import type { ChatMessage } from '../../composables/useChat'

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
  setActivePinia(createPinia())
  openExternalUrl.mockClear()
  copyText.mockClear()
})

function citations(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    n: i + 1,
    url: `https://example.com/doc-${i + 1}`,
    title: `来源 ${i + 1}`,
  }))
}

function assistantMessage(over: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: '9',
    role: 'assistant',
    content: '结论见 [^1^]。',
    createdAt: '2026-12-10 10:00:00',
    metadata: { citations: citations(2) },
    ...over,
  } as ChatMessage
}

async function mount(message: ChatMessage): Promise<{ host: HTMLElement; unmount: () => void }> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () => h(MessageBubble as never, { message, sessionId: '1', isLast: true } as never),
  })
  app.use(ElementPlus)
  app.config.warnHandler = () => {}
  app.mount(host)
  await nextTick()
  await nextTick()
  return { host, unmount: () => app.unmount() }
}

describe('MessageBubble 引用来源区', () => {
  it('来源区渲染在正文之后、文件变更面板之前', async () => {
    const { host, unmount } = await mount(
      assistantMessage({
        fileChanges: [{ path: 'a.ts', kind: 'modify', additions: 1, deletions: 0 } as never],
      }),
    )
    const bubble = host.querySelector('.message-bubble') as HTMLElement
    const citationsEl = bubble.querySelector('.message-citations') as HTMLElement
    expect(citationsEl).not.toBeNull()
    const panel = bubble.querySelector('[class*="file-change"]') as HTMLElement
    expect(panel).not.toBeNull()
    // DOCUMENT_POSITION_FOLLOWING = panel 在 citations 之后
    expect(citationsEl.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    unmount()
  })

  it('无 citations 的助手消息不渲染来源区', async () => {
    const { host, unmount } = await mount(assistantMessage({ metadata: {} }))
    expect(host.querySelector('.message-citations')).toBeNull()
    unmount()
  })

  it('用户消息即便带 metadata.citations 也不渲染来源区', async () => {
    const { host, unmount } = await mount(assistantMessage({ role: 'user' }))
    expect(host.querySelector('.message-citations')).toBeNull()
    unmount()
  })

  it('条目带 1 基 data-cite-item 锚点与展示序号', async () => {
    const { host, unmount } = await mount(assistantMessage())
    const items = host.querySelectorAll('.cite-item')
    expect(items).toHaveLength(2)
    expect(items[0]!.getAttribute('data-cite-item')).toBe('1')
    expect(items[1]!.getAttribute('data-cite-item')).toBe('2')
    expect(items[0]!.textContent).toContain('[1]')
    expect(items[0]!.textContent).toContain('来源 1')
    unmount()
  })

  it('点击条目经统一 openExternalUrl 外跳，不走 window.open', async () => {
    const windowOpen = vi.spyOn(window, 'open').mockImplementation(() => null)
    const { host, unmount } = await mount(assistantMessage())
    ;(host.querySelectorAll('.cite-item')[0] as HTMLElement).click()
    await nextTick()
    expect(openExternalUrl).toHaveBeenCalledWith('https://example.com/doc-1')
    expect(windowOpen).not.toHaveBeenCalled()
    windowOpen.mockRestore()
    unmount()
  })

  it('≥4 条默认折叠，点击标题展开', async () => {
    const { host, unmount } = await mount(assistantMessage({ metadata: { citations: citations(4) } }))
    expect((host.querySelector('.cite-list') as HTMLElement).style.display).toBe('none')
    ;(host.querySelector('.cite-toggle') as HTMLElement).click()
    await nextTick()
    expect((host.querySelector('.cite-list') as HTMLElement).style.display).not.toBe('none')
    unmount()
  })

  it('复制消息时剥掉引用标记，剪贴板里不出现 [^n^]', async () => {
    const { host, unmount } = await mount(assistantMessage())
    const copyBtn = host.querySelector('.copy-btn') as HTMLElement
    expect(copyBtn).not.toBeNull()
    copyBtn.click()
    await nextTick()
    await nextTick()
    expect(copyText).toHaveBeenCalledTimes(1)
    const copied = copyText.mock.calls[0]![0]
    expect(copied).not.toContain('[^1^]')
    expect(copied).toContain('结论见')
    unmount()
  })
})
