// @vitest-environment jsdom
/**
 * 用户消息的展示出口一律走剥离注入行后的 userText / displayText 口径：
 * 落库文本 part 带 `[图片 N] <url>` 行（给 Agent 下载文件本体），而本地乐观消息只有正文，
 * 历史重拉后不剥离就会让气泡「多出一行」，看起来像消息被服务端改掉。
 *
 * 原先断言「模板表达式必须引用哪个 computed」，改成真挂载断言渲染结果：
 * 只要行为正确（注入行不出现、复制/指令拿到剥离正文）就不误报，实现可自由重构。
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'

const copyText = vi.fn<(text: string) => Promise<boolean>>(async () => true)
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
  copyText.mockClear()
})

/** 落库口径：正文 + 追加的图片 URL 行（Agent 需要它下载文件本体） */
const STORED = '看下这张图\n[图片 1] https://mao.example/uploads/a.png'

function userMessage(content: string, over: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: '5',
    role: 'user',
    content,
    createdAt: '2026-12-10 10:00:00',
    images: ['https://mao.example/uploads/a.png'],
    ...over,
  } as ChatMessage
}

async function mount(
  message: ChatMessage,
  extra: Record<string, unknown> = {},
): Promise<{ host: HTMLElement; emitted: Array<[string, unknown[]]>; unmount: () => void }> {
  const emitted: Array<[string, unknown[]]> = []
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () =>
      h(MessageBubble as never, {
        message,
        sessionId: '1',
        isLast: true,
        canEdit: true,
        onAddToCommand: (...args: unknown[]) => emitted.push(['addToCommand', args]),
        ...extra,
      } as never),
  })
  app.use(ElementPlus)
  app.config.warnHandler = () => {}
  app.mount(host)
  // MarkdownContent 的正文是异步渲染（首次高亮延迟），等它落位
  for (let i = 0; i < 6; i++) {
    await nextTick()
    await new Promise((r) => setTimeout(r, 0))
  }
  return { host, unmount: () => app.unmount(), emitted }
}

describe('用户消息正文剥离注入行', () => {
  it('气泡正文不显示 [图片 N] URL 行', async () => {
    const { host, unmount } = await mount(userMessage(STORED))
    const text = host.querySelector('.user-text-content')!.textContent ?? ''
    expect(text).toContain('看下这张图')
    expect(text).not.toContain('https://mao.example/uploads/a.png')
    expect(text).not.toContain('[图片 1]')
    unmount()
  })

  it('「添加到我的指令」拿到剥离后的正文', async () => {
    const { host, emitted, unmount } = await mount(userMessage(STORED))
    ;(host.querySelector('.add-command-btn') as HTMLElement).click()
    await nextTick()
    expect(emitted).toHaveLength(1)
    const [name, args] = emitted[0]!
    expect(name).toBe('addToCommand')
    expect(args[0]).toBe('看下这张图')
    unmount()
  })

  it('复制用户消息得到剥离后的正文', async () => {
    const { host, unmount } = await mount(userMessage(STORED))
    ;(host.querySelector('.copy-btn') as HTMLElement).click()
    await nextTick()
    await nextTick()
    expect(copyText).toHaveBeenCalledTimes(1)
    expect(copyText.mock.calls[0]![0]).toBe('看下这张图')
    unmount()
  })

  it('编辑框回填剥离后的正文（不把注入行当正文提交）', async () => {
    const { host, unmount } = await mount(userMessage(STORED), { isEditing: true })
    const editor = host.querySelector('.message-edit') as HTMLElement
    expect(editor).not.toBeNull()
    expect(editor.textContent).toContain('看下这张图')
    expect(editor.textContent).not.toContain('https://mao.example/uploads/a.png')
    unmount()
  })

  it('助手消息仍按原始 content 渲染，不误伤', async () => {
    const { host, unmount } = await mount(
      userMessage('助手回复里的 https://example.com/x 应保留', { role: 'assistant' }),
    )
    expect(host.querySelector('.assistant-text')!.textContent).toContain('https://example.com/x')
    unmount()
  })
})
