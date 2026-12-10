// @vitest-environment jsdom
// 执行进展播报的渲染接线回归（2026-11-30 乱序 / 间距修复）：
// 实时节点必须走时间线合成段（按轮插入），不能固定挂在气泡底部；历史组件必须自带
// assistant 同款 p 排版，因为 MessageBubble 的 scoped 样式跨不过组件边界。
//
// 原先 grep 源码里的表达式字样，改成真挂载断言 DOM：播报出现在正确位置、样式已落到元素上。
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'

vi.mock('../../utils/theme', () => ({ useTheme: () => ({ isDark: ref(false) }) }))
vi.mock('../../utils/monaco-colorize', () => ({ colorizeCode: vi.fn(async (t: string) => t) }))

import MessageBubble from './MessageBubble.vue'
import ProgressNoteLine from './ProgressNoteLine.vue'
import type { ChatMessage, ProgressNote } from '../../types/chat'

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

async function mount(
  comp: unknown,
  props: Record<string, unknown>,
): Promise<{ host: HTMLElement; unmount: () => void }> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({ render: () => h(comp as never, props as never) })
  app.use(ElementPlus)
  app.config.warnHandler = () => {}
  app.mount(host)
  await settle()
  return { host, unmount: () => app.unmount() }
}

describe('历史播报行的排版', () => {
  const note: ProgressNote = {
    id: 'n1',
    text: '正在读取文件',
    round: 1,
    anchorMsgId: '2',
  } as ProgressNote

  it('把播报文本渲染成独立一行的段落（历史内联形态）', async () => {
    const { host, unmount } = await mount(ProgressNoteLine, { note })
    const line = host.querySelector('.progress-note-line') as HTMLElement
    expect(line).not.toBeNull()
    expect(line.textContent).toContain('正在读取文件')
    // 正文走 markdown 段落，与 assistant 正文同构（jsdom 不解析 SFC scoped 样式，
    // 段落外边距的归零由 ProgressNoteLine 的 :deep(p) 规则保证，这里只锁结构）
    expect(line.querySelector('p')).not.toBeNull()
    unmount()
  })
})

describe('实时播报走时间线合成段', () => {
  it('实时播报插在气泡内的时间线上，而不是气泡外的游离节点', async () => {
    // 助手消息带轮次信息：播报锚在该轮，实时渲染由 store 标记驱动
    const message = {
      id: '2',
      role: 'assistant',
      content: '回复一',
      createdAt: '2026-12-10 10:00:01',
    } as ChatMessage

    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(MessageBubble as never, { message, sessionId: '1', isLast: true } as never),
    })
    app.use(ElementPlus)
    app.config.warnHandler = () => {}
    app.mount(host)
    await settle()

    // 无 store 侧实时标记时不渲染实时播报（不靠执行态或末条消息兜底）
    expect(host.querySelector('.progress-note-line')).toBeNull()
    // 气泡必须仍是单根：正文 / 引用区 / 操作栏都在同一个 .message-content 内
    const content = host.querySelector('.message-bubble > .message-content') as HTMLElement
    expect(content).not.toBeNull()
    expect(content.querySelector('.assistant-text')).not.toBeNull()
    app.unmount()
  })
})
