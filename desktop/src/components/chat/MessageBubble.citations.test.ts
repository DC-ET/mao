// @vitest-environment jsdom
/**
 * 回复引用溯源（技术方案 2026-10-12；UI/交互重设计）：
 * (1) 来源区渲染在正文之后、文件变更面板之前；(2) 条目带 data-cite-item 锚点、序号微章与点击外跳；
 * (3) 复制单条来源链接不触发外跳且无障碍可命名；(4) ≥4 条默认折叠并展示去重域名预览；
 * (5) 折叠态点击正文上标自动展开来源区并脉冲高亮；(6) 悬停正文上标弹出预览浮层且可一键打开；
 * (7) 悬停来源卡片反向高亮正文对应上标；(8) 复制消息剥掉 [^n^] 标记。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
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

afterEach(() => {
  vi.useRealTimers()
})

function citations(n: number) {
  const hosts = ['news.qq.com', 'www.163.com', 'github.com', 'example.org', 'zh.wikipedia.org']
  return Array.from({ length: n }, (_, i) => ({
    n: i + 1,
    url: `https://${hosts[i % hosts.length]}/doc-${i + 1}`,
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

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await nextTick()
    await new Promise((r) => setTimeout(r, 0))
  }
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
  await settle()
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

  it('条目带 1 基 data-cite-item 锚点、序号微章、去 www 域名与标题', async () => {
    const { host, unmount } = await mount(assistantMessage())
    const items = host.querySelectorAll('.cite-item')
    expect(items).toHaveLength(2)
    expect(items[0]!.getAttribute('data-cite-item')).toBe('1')
    expect(items[1]!.getAttribute('data-cite-item')).toBe('2')
    expect(items[0]!.querySelector('.cite-index')?.textContent?.trim()).toBe('1')
    expect(items[0]!.querySelector('.cite-title')?.textContent?.trim()).toBe('来源 1')
    expect(items[0]!.querySelector('.cite-domain')?.textContent?.trim()).toBe('news.qq.com')
    expect(items[1]!.querySelector('.cite-domain')?.textContent?.trim()).toBe('163.com')
    unmount()
  })

  it('点击条目经统一 openExternalUrl 外跳，不走 window.open', async () => {
    const windowOpen = vi.spyOn(window, 'open').mockImplementation(() => null)
    const { host, unmount } = await mount(assistantMessage())
    ;(host.querySelectorAll('.cite-item')[0] as HTMLElement).click()
    await nextTick()
    expect(openExternalUrl).toHaveBeenCalledWith('https://news.qq.com/doc-1')
    expect(windowOpen).not.toHaveBeenCalled()
    windowOpen.mockRestore()
    unmount()
  })

  it('点击条目复制链接按钮只复制 URL 不触发外跳，且带可访问名称', async () => {
    const { host, unmount } = await mount(assistantMessage())
    const copyBtn = host.querySelector('.cite-copy-btn') as HTMLButtonElement
    expect(copyBtn).not.toBeNull()
    expect(copyBtn.getAttribute('aria-label')).toBe('复制链接')
    expect(copyBtn.getAttribute('title')).toBe('复制链接')

    copyBtn.click()
    await nextTick()
    await nextTick()

    expect(copyText).toHaveBeenCalledWith('https://news.qq.com/doc-1')
    expect(openExternalUrl).not.toHaveBeenCalled()
    expect(copyBtn.classList.contains('copied')).toBe(true)
    expect(copyBtn.getAttribute('aria-label')).toBe('已复制链接')
    unmount()
  })

  it('≥4 条默认折叠并展示去重域名预览，点击胶囊展开后隐藏预览', async () => {
    const { host, unmount } = await mount(assistantMessage({ metadata: { citations: citations(4) } }))
    const toggle = host.querySelector('.cite-toggle') as HTMLButtonElement
    const list = host.querySelector('.cite-list') as HTMLElement
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(list.style.display).toBe('none')
    expect(host.querySelector('.cite-preview-text')?.textContent).toContain('news.qq.com、163.com +2')

    toggle.click()
    await nextTick()
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(list.style.display).not.toBe('none')
    expect(host.querySelector('.cite-preview-text')).toBeNull()
    unmount()
  })

  it('折叠态点击正文上标会自动展开来源区并高亮对应卡片', async () => {
    const { host, unmount } = await mount(
      assistantMessage({
        content: '结论见 [^2^]。',
        metadata: { citations: citations(4) },
      }),
    )
    const list = host.querySelector('.cite-list') as HTMLElement
    expect(list.style.display).toBe('none')

    const sup = host.querySelector('.cite-ref[data-cite="2"]') as HTMLElement
    expect(sup).not.toBeNull()
    sup.click()
    await nextTick()
    await nextTick()

    expect(list.style.display).not.toBe('none')
    const item = host.querySelector('[data-cite-item="2"]') as HTMLElement
    expect(item.classList.contains('cite-item-flash')).toBe(true)
    unmount()
  })

  it('悬停正文上标弹出预览浮层，点击浮层打开外链并关闭浮层', async () => {
    const { host, unmount } = await mount(assistantMessage())
    const sup = host.querySelector('.cite-ref[data-cite="1"]') as HTMLElement
    expect(sup).not.toBeNull()

    vi.useFakeTimers()
    sup.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    vi.advanceTimersByTime(150)
    await nextTick()

    const hoverCard = document.body.querySelector('.cite-hover-card') as HTMLElement
    expect(hoverCard).not.toBeNull()
    expect(hoverCard.textContent).toContain('来源 1')
    expect(hoverCard.textContent).toContain('news.qq.com')

    hoverCard.click()
    await nextTick()
    expect(openExternalUrl).toHaveBeenCalledWith('https://news.qq.com/doc-1')
    expect(document.body.querySelector('.cite-hover-card')).toBeNull()
    unmount()
  })

  it('悬停来源卡片时反向联动高亮正文对应上标，移出后取消', async () => {
    const { host, unmount } = await mount(assistantMessage())
    const sup = host.querySelector('.cite-ref[data-cite="1"]') as HTMLElement
    const item = host.querySelector('[data-cite-item="1"]') as HTMLElement
    expect(sup).not.toBeNull()

    item.dispatchEvent(new MouseEvent('mouseenter'))
    await nextTick()
    expect(sup.classList.contains('cite-ref-linked')).toBe(true)

    item.dispatchEvent(new MouseEvent('mouseleave'))
    await nextTick()
    expect(sup.classList.contains('cite-ref-linked')).toBe(false)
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
