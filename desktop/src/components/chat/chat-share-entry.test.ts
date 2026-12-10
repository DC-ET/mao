// @vitest-environment jsdom
// 回归：对话区「分享会话」图标入口（任务列表右键「分享…」的同一弹窗）。
// 锁死三件事：(1) 助手回复上有分享按钮且点击派发 share；(2) ChatRoundList 把入口
// 透传到每轮最终回复并冒泡上来；(3) 只读分享页不展示入口。
//
// 原先用源码 grep 断言「哪个组件里有 shareEnabled 字样」，改成真挂载断言按钮行为。
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'

vi.mock('../../utils/theme', () => ({ useTheme: () => ({ isDark: ref(false) }) }))
vi.mock('../../utils/monaco-colorize', () => ({ colorizeCode: vi.fn(async (t: string) => t) }))

import MessageBubble from './MessageBubble.vue'
import ChatRoundList from './ChatRoundList.vue'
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

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await nextTick()
    await new Promise((r) => setTimeout(r, 0))
  }
}

function message(role: 'user' | 'assistant', over: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: role === 'user' ? '1' : '2',
    role,
    content: role === 'user' ? '你好' : '回复一',
    createdAt: '2026-12-10 10:00:00',
    ...over,
  } as ChatMessage
}

describe('对话区分享会话入口', () => {
  it('助手回复在开启 shareEnabled 时渲染分享按钮，点击派发 share', async () => {
    const onShare = vi.fn()
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () =>
        h(MessageBubble as never, {
          message: message('assistant'),
          sessionId: '1',
          isLast: true,
          shareEnabled: true,
          onShare,
        } as never),
    })
    app.use(ElementPlus)
    app.config.warnHandler = () => {}
    app.mount(host)
    await settle()

    const btn = host.querySelector('.share-btn-icon') as HTMLElement
    expect(btn).not.toBeNull()
    expect(btn.getAttribute('aria-label')).toBe('分享会话')
    btn.click()
    await nextTick()
    expect(onShare).toHaveBeenCalledTimes(1)
    app.unmount()
  })

  it('未开启 shareEnabled 时不渲染分享按钮', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(MessageBubble as never, { message: message('assistant'), sessionId: '1' } as never),
    })
    app.use(ElementPlus)
    app.config.warnHandler = () => {}
    app.mount(host)
    await settle()
    expect(host.querySelector('.share-btn-icon')).toBeNull()
    app.unmount()
  })

  it('用户消息不渲染分享按钮（只在助手回复上）', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () =>
        h(MessageBubble as never, {
          message: message('user'),
          sessionId: '1',
          shareEnabled: true,
        } as never),
    })
    app.use(ElementPlus)
    app.config.warnHandler = () => {}
    app.mount(host)
    await settle()
    expect(host.querySelector('.share-btn-icon')).toBeNull()
    app.unmount()
  })

  it('ChatRoundList 把 shareEnabled 透传到每轮最终回复，并冒泡 share 事件', async () => {
    const onShare = vi.fn()
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () =>
        h(ChatRoundList as never, {
          messages: [message('user'), message('assistant')],
          sending: false,
          sessionId: '1',
          shareEnabled: true,
          onShare,
        } as never),
    })
    app.use(ElementPlus)
    app.config.warnHandler = () => {}
    app.mount(host)
    await settle()

    const btn = host.querySelector('.share-btn-icon') as HTMLElement
    expect(btn).not.toBeNull()
    btn.click()
    await nextTick()
    expect(onShare).toHaveBeenCalledTimes(1)
    app.unmount()
  })

  it('ChatRoundList 未开启时不透传，最终回复上没有入口', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () =>
        h(ChatRoundList as never, {
          messages: [message('user'), message('assistant')],
          sending: false,
          sessionId: '1',
        } as never),
    })
    app.use(ElementPlus)
    app.config.warnHandler = () => {}
    app.mount(host)
    await settle()
    expect(host.querySelector('.share-btn-icon')).toBeNull()
    app.unmount()
  })
})
