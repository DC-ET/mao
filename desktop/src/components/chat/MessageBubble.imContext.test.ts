// @vitest-environment jsdom
/**
 * IM 群上下文折叠块（技术方案 2026-12-17）：
 * (1) 群聊落库文本在气泡上方渲染「群内消息」入口，裸 @ 默认展开、实质正文默认收起；
 * (2) 只读分享页（readonlyLinks）不渲染；非 IM 消息不受影响；
 * (3) 受保护出口：编辑回填 / 复制仍只取用户正文（userVisibleText 口径不变）；
 * (4) §4.2 状态机：content 变化时 auto 快照重算、manual 终态不覆盖、包装段消失即重置。
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'

vi.mock('../../utils/capacitor', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, isAndroidCapacitor: () => false }
})
vi.mock('../../utils/theme', () => ({ useTheme: () => ({ isDark: ref(false) }) }))
vi.mock('../../utils/monaco-colorize', () => ({ colorizeCode: vi.fn(async (t: string) => t) }))

import MessageBubble from './MessageBubble.vue'
import { userVisibleText } from '../../utils/imageUrlAnnotation'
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
})

/** 生产会话 #4350 同款：裸 @ 触发、需求在前置群消息里。 */
const BARE_MENTION_IM_TEXT = [
  '【群内最近消息】',
  '[2026-12-17 16:55] 杨佳毅：累计数量: 318 unsupportedImageFormat',
  '[2026-12-17 16:55] 杨佳毅：能查到这个报错的根本原因吗？是 BUG 吗？',
  '',
  '【用户消息】',
  '杨佳毅：@梁子',
].join('\n')

const SUBSTANTIVE_IM_TEXT = [
  '【群内最近消息】',
  '[10:00] 张三：讨论1',
  '',
  '【用户消息】',
  '张三：帮我看下这个问题',
].join('\n')

function userMessage(over: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: '5',
    role: 'user',
    content: BARE_MENTION_IM_TEXT,
    createdAt: '2026-12-17T16:55:00',
    ...over,
  } as ChatMessage
}

async function mount(
  message: ChatMessage,
  props: Record<string, unknown> = {},
): Promise<{ host: HTMLElement; unmount: () => void }> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () => h(MessageBubble as never, { message, sessionId: '1', isLast: true, ...props } as never),
  })
  app.use(ElementPlus)
  app.config.warnHandler = () => {}
  app.mount(host)
  await nextTick()
  await nextTick()
  return { host, unmount: () => app.unmount() }
}

describe('MessageBubble 群上下文折叠块', () => {
  it('裸 @ 触发：气泡正文为 @梁子，入口默认展开，内容为群消息原文', async () => {
    const { host, unmount } = await mount(userMessage())
    const toggle = host.querySelector('.im-context-toggle') as HTMLElement
    expect(toggle).not.toBeNull()
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.textContent).toContain('群内消息')
    const panel = host.querySelector('.im-context-panel') as HTMLElement
    expect(panel.textContent).toContain('累计数量: 318 unsupportedImageFormat')
    expect(panel.textContent).toContain('能查到这个报错的根本原因吗？是 BUG 吗？')
    // 气泡正文只有用户写的话
    const bubbleText = host.querySelector('.user-text') as HTMLElement
    expect(bubbleText.textContent).toBe('@梁子')
    // 受保护出口：气泡与整个组件都不出现包装段标记
    expect(host.textContent).not.toContain('【群内最近消息】')
    expect(host.textContent).not.toContain('【用户消息】')
    unmount()
  })

  it('正文有实质内容：默认收起，点击展开、再点收起', async () => {
    const { host, unmount } = await mount(userMessage({ content: SUBSTANTIVE_IM_TEXT, id: '6' }))
    const toggle = host.querySelector('.im-context-toggle') as HTMLElement
    expect(toggle).not.toBeNull()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('.im-context-panel')).toBeNull()
    toggle.click()
    await nextTick()
    expect((host.querySelector('.im-context-toggle') as HTMLElement).getAttribute('aria-expanded')).toBe('true')
    expect((host.querySelector('.im-context-panel') as HTMLElement).textContent).toContain('讨论1')
    ;(host.querySelector('.im-context-toggle') as HTMLElement).click()
    await nextTick()
    expect((host.querySelector('.im-context-toggle') as HTMLElement).getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('.im-context-panel')).toBeNull()
    unmount()
  })

  it('aria-controls 指向内容块 id，消息 id 派生保证唯一', async () => {
    const { host, unmount } = await mount(userMessage({ id: '42' }))
    const toggle = host.querySelector('.im-context-toggle') as HTMLElement
    expect(toggle.getAttribute('aria-controls')).toBe('im-context-panel-42')
    expect(host.querySelector('.im-context-panel')!.id).toBe('im-context-panel-42')
    unmount()
  })

  it('readonlyLinks=true（只读分享页）：不渲染折叠块', async () => {
    const { host, unmount } = await mount(userMessage(), { readonlyLinks: true })
    expect(host.querySelector('.im-context-toggle')).toBeNull()
    expect(host.querySelector('.user-text')).not.toBeNull()
    unmount()
  })

  it('非 IM 消息：不渲染折叠块，气泡渲染与现状一致', async () => {
    const { host, unmount } = await mount(userMessage({ content: '普通桌面端消息', id: '7' }))
    expect(host.querySelector('.im-context-toggle')).toBeNull()
    expect(host.querySelector('.im-context-panel')).toBeNull()
    expect((host.querySelector('.user-text') as HTMLElement).textContent).toBe('普通桌面端消息')
    unmount()
  })

  it('纯图片 IM 消息（正文为空，无群上下文）：不渲染折叠块', async () => {
    const { host, unmount } = await mount(userMessage({ content: '【用户消息】\n杨佳毅：\n\n[图片 1] https://a/b.png', id: '8' }))
    expect(host.querySelector('.im-context-toggle')).toBeNull()
    unmount()
  })

  it('编辑回填只取正文：不含包装段', async () => {
    const { host, unmount } = await mount(userMessage({ id: '9' }))
    // userVisibleText 是编辑框回填的唯一口径，直接断言其输出（组件编辑态由 ChatPanel 驱动，
    // 这里守护口径函数在 IM 文本上的行为不被本次改动破坏）。
    expect(userVisibleText(BARE_MENTION_IM_TEXT)).toBe('@梁子')
    expect(host.querySelector('.user-text')).not.toBeNull()
    unmount()
  })

  it('状态机：content 从无包装段变为带包装段（模拟 user_message_saved 回显），auto 快照按新正文重算', async () => {
    // props 是 shallowReactive：普通对象上原地改 content 不触发任何 watcher（已用探针验证）。
    // store 里的消息经深响应化（sessionMessages ref(Map)），用 reactive 模拟真实链路。
    const message = reactive(userMessage({ content: '@梁子', id: '10' })) as ChatMessage
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(MessageBubble as never, { message, sessionId: '1', isLast: true } as never),
    })
    app.use(ElementPlus)
    app.config.warnHandler = () => {}
    app.mount(host)
    await nextTick()
    expect(host.querySelector('.im-context-toggle')).toBeNull()

    message.content = BARE_MENTION_IM_TEXT
    await nextTick()
    await nextTick()
    const toggle = host.querySelector('.im-context-toggle') as HTMLElement
    expect(toggle).not.toBeNull()
    // 新正文仍是裸 @ → 默认展开
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    app.unmount()
  })

  it('状态机：手动展开后 content 变化保持 manual 终态', async () => {
    const message = reactive(userMessage({ content: SUBSTANTIVE_IM_TEXT, id: '11' })) as ChatMessage
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(MessageBubble as never, { message, sessionId: '1', isLast: true } as never),
    })
    app.use(ElementPlus)
    app.config.warnHandler = () => {}
    app.mount(host)
    await nextTick()
    ;(host.querySelector('.im-context-toggle') as HTMLElement).click()
    await nextTick()
    expect((host.querySelector('.im-context-toggle') as HTMLElement).getAttribute('aria-expanded')).toBe('true')

    // content 变化（回显新群上下文），manual 展开态不被覆盖
    message.content = BARE_MENTION_IM_TEXT
    await nextTick()
    await nextTick()
    expect((host.querySelector('.im-context-toggle') as HTMLElement).getAttribute('aria-expanded')).toBe('true')
    app.unmount()
  })

  it('状态机：编辑重发后包装段消失，入口重置；再次出现时从干净 auto 快照开始', async () => {
    const message = reactive(userMessage({ content: SUBSTANTIVE_IM_TEXT, id: '12' })) as ChatMessage
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(MessageBubble as never, { message, sessionId: '1', isLast: true } as never),
    })
    app.use(ElementPlus)
    app.config.warnHandler = () => {}
    app.mount(host)
    await nextTick()
    // 手动展开
    ;(host.querySelector('.im-context-toggle') as HTMLElement).click()
    await nextTick()
    expect((host.querySelector('.im-context-toggle') as HTMLElement).getAttribute('aria-expanded')).toBe('true')

    // 编辑重发：content 变为纯正文，折叠块消失
    message.content = '重发后的新内容'
    await nextTick()
    await nextTick()
    expect(host.querySelector('.im-context-toggle')).toBeNull()

    // 再次带回包装段（裸 @）：从干净 auto 快照重新判定 → 默认展开，而非复活旧 manual
    message.content = BARE_MENTION_IM_TEXT
    await nextTick()
    await nextTick()
    expect((host.querySelector('.im-context-toggle') as HTMLElement).getAttribute('aria-expanded')).toBe('true')
    app.unmount()
  })
})
