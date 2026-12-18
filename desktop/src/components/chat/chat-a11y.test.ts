// @vitest-environment jsdom
// 回归：键盘、焦点与命中区可达性（技术方案 docs/plan/2026-11/2026-11-07-keyboard-focus-hit-area-technical-design.md）。
//
// 原先逐条 grep 源码里的 class / 属性字样，改成真挂载断言可访问性行为：
// role / aria 属性、原生 button 可聚焦性、点击后的展开状态。模板重构只要语义不变就不会误报。
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'

vi.mock('../../utils/theme', () => ({ useTheme: () => ({ isDark: ref(false) }) }))
vi.mock('../../utils/monaco-colorize', () => ({ colorizeCode: vi.fn(async (t: string) => t) }))

import MessageBubble from './MessageBubble.vue'
import ChatRoundList from './ChatRoundList.vue'
import QueuePanel from './QueuePanel.vue'
import { useSessionStore } from '../../stores/session'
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

async function mountComp(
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

const assistant: ChatMessage = {
  id: '2',
  role: 'assistant',
  content: '回复一',
  createdAt: '2026-12-10 10:00:00',
} as ChatMessage

describe('复制按钮的可访问名称', () => {
  it('复制按钮同时有 title 与 aria-label（无可见文本的图标钮必须可命名）', async () => {
    const { host, unmount } = await mountComp(MessageBubble, { message: assistant, sessionId: '1' })
    const btn = host.querySelector('.copy-btn') as HTMLElement
    expect(btn).not.toBeNull()
    expect(btn.getAttribute('aria-label')).toBe('复制消息')
    expect(btn.getAttribute('title')).toBe('复制消息')
    unmount()
  })
})

describe('步骤折叠块的键盘可达性', () => {
  it('步骤摘要是原生 button，带 aria-expanded，点击可展开', async () => {
    // 轮次结构：用户 → 工具步骤（被折叠进「已执行 N 个步骤」）→ 最终回复
    const messages = [
      { id: '1', role: 'user', content: '你好', createdAt: '2026-12-10 10:00:00' },
      {
        id: '2',
        role: 'assistant',
        content: '',
        createdAt: '2026-12-10 10:00:01',
        updatedAt: '2026-12-10 10:00:02',
        toolCalls: [{ id: 'c1', name: 'read_file', input: {}, status: 'OK', result: 'ok' }],
      },
      {
        id: '3',
        role: 'assistant',
        content: '回复一',
        createdAt: '2026-12-10 10:00:03',
      },
    ] as ChatMessage[]
    const { host, unmount } = await mountComp(ChatRoundList, { messages, sending: false, sessionId: '1' })
    const summary = host.querySelector('.steps-summary') as HTMLButtonElement
    expect(summary).not.toBeNull()
    // 原生 button 才能被键盘 Tab 聚焦并由 Enter / Space 激活
    expect(summary.tagName).toBe('BUTTON')
    expect(summary.getAttribute('aria-expanded')).toBe('false')
    summary.click()
    await nextTick()
    expect((host.querySelector('.steps-summary') as HTMLElement).getAttribute('aria-expanded')).toBe('true')
    unmount()
  })
})

describe('动态状态播报', () => {
  it('子代理等待不显示排队说明；恢复阻断仍提示并保留指定项操作', async () => {
    const store = useSessionStore()
    const dispatch = {
      sessionId: 9, revision: 1, mainState: 'IDLE', activeChildren: 2, unhandledResults: 0,
      queuePausedReason: 'CHILDREN_ACTIVE', queuedCount: 2, canSendNow: true, canStopTask: true,
    } as const
    store.applySessionDispatch('9', dispatch)
    store.setQueueMessages('9', ['11:00:00', '10:00:00'].map((time, i) => ({
      id: String(i), sessionId: '9', content: '任务', createdAt: `2026-12-10 ${time}`, sortOrder: i,
    })))
    const { host, unmount } = await mountComp(QueuePanel, { sessionId: '9' })
    expect(host.textContent).toContain('待发送消息 (2)')
    expect(host.textContent).not.toContain('子代理仍在执行')
    expect(host.textContent).not.toContain('等待后台任务及结果处理完成后执行')
    expect(host.textContent).not.toContain('最早排队')
    expect(host.querySelectorAll('button[title="立即发送"]')).toHaveLength(2)
    expect(host.querySelectorAll('button[title="删除"]')).toHaveLength(2)
    store.applySessionDispatch('9', { ...dispatch, revision: 2, mainState: 'RUNNING', canSendNow: false })
    await nextTick()
    expect(host.textContent).not.toContain('等待后台任务及结果处理完成后执行')
    store.applySessionDispatch('9', {
      ...dispatch, revision: 3, mainState: 'IDLE', queuePausedReason: 'RESULTS_PENDING', activeChildren: 0, unhandledResults: 1,
    })
    await nextTick()
    expect(host.textContent).not.toContain('子代理结果待处理')
    expect(host.textContent).not.toContain('最早排队')
    store.applySessionDispatch('9', {
      ...dispatch, revision: 4, mainState: 'WAITING_SUBAGENTS', queuePausedReason: 'WAKE_RESERVED', activeChildren: 0, unhandledResults: 0,
    })
    await nextTick()
    expect(host.textContent).not.toContain('正在处理子代理结果')
    expect(host.textContent).not.toContain('等待后台任务及结果处理完成后执行')
    store.applySessionDispatch('9', { ...dispatch, revision: 5, queuePausedReason: 'RECOVERY_REQUIRED' })
    await nextTick()
    expect(host.textContent).toContain('核实已有结果后选择继续或忽略')
    expect(host.textContent).toContain('最早排队：2026-12-10 10:00:00')
    store.applySessionDispatch('9', { ...dispatch, revision: 6, activeChildren: 0, canStopTask: false, queuePausedReason: 'QUEUE_PAUSED' })
    await nextTick()
    expect(host.textContent).toContain('排队消息已保留')
    expect(host.textContent).not.toContain('后台任务中断')
    expect(host.textContent).not.toContain('等待后台任务')
    unmount()
  })

  it('队列标题带 role=status + aria-live=polite', async () => {
    const store = useSessionStore()
    vi.spyOn(store, 'activeQueueMessages', 'get').mockReturnValue([
      { id: 'q1', content: '排队一', createdAt: '2026-12-10 10:00:00' },
    ] as never)
    const { host, unmount } = await mountComp(QueuePanel, {})
    const title = host.querySelector('.queue-title') as HTMLElement
    expect(title).not.toBeNull()
    expect(title.getAttribute('role')).toBe('status')
    expect(title.getAttribute('aria-live')).toBe('polite')
    unmount()
  })
})
