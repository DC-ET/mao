// @vitest-environment jsdom
/**
 * 发送人只在共享会话的用户气泡上展示。
 * 个人 / 通道会话即使消息带了 sender，也不把名字画在时间旁边。
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'

vi.mock('../../utils/capacitor', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, isAndroidCapacitor: () => false }
})
vi.mock('../../utils/theme', () => ({ useTheme: () => ({ isDark: ref(false) }) }))
vi.mock('../../utils/monaco-colorize', () => ({ colorizeCode: vi.fn(async (t: string) => t) }))

import MessageBubble from './MessageBubble.vue'
import { useAuthStore } from '../../stores/auth'
import { useSessionStore } from '../../stores/session'
import type { ChatMessage } from '../../composables/useChat'
import type { Session } from '../../stores/session/types'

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
  useAuthStore().user = {
    id: 2,
    username: 'me',
    displayName: '我',
    email: 'me@example.com',
    avatarUrl: '',
    authSource: 'LOCAL',
  }
})

function session(id: string, sharedWorkspaceId?: number | null): Session {
  return {
    id,
    agentId: '1',
    agentName: '编码',
    title: '寒暄',
    executionMode: sharedWorkspaceId != null ? 'CLOUD' : 'LOCAL',
    status: 'ACTIVE',
    phase: 'IDLE',
    createdAt: '2026-12-24T15:48:00',
    updatedAt: '2026-12-24T15:48:00',
    messageCount: 1,
    elapsedMs: 0,
    running: false,
    sharedWorkspaceId: sharedWorkspaceId ?? null,
  }
}

function userMessage(senderId = 1, displayName = '杨佳毅'): ChatMessage {
  return {
    id: '11',
    role: 'user',
    content: '你好，在吗',
    createdAt: '2026-12-24T15:48:00',
    senderUserId: senderId,
    sender: { id: senderId, displayName, avatarUrl: null },
  } as ChatMessage
}

async function mount(sessionId: string, message = userMessage()): Promise<{ host: HTMLElement; unmount: () => void }> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () => h(MessageBubble as never, {
      message,
      sessionId,
      showTime: true,
      isLast: true,
    } as never),
  })
  app.use(ElementPlus)
  app.config.warnHandler = () => {}
  app.mount(host)
  await nextTick()
  await nextTick()
  return { host, unmount: () => app.unmount() }
}

describe('MessageBubble 发送人', () => {
  it('普通会话不显示发送人姓名', async () => {
    useSessionStore().upsertSessionEntity(session('2712'))
    const { host, unmount } = await mount('2712')
    expect(host.querySelector('.message-sender')).toBeNull()
    expect(host.textContent).toContain('你好，在吗')
    expect(host.textContent).not.toContain('杨佳毅')
    unmount()
  })

  it('共享会话在用户气泡上方显示发送人', async () => {
    useSessionStore().upsertSessionEntity(session('88', 3))
    const { host, unmount } = await mount('88')
    const sender = host.querySelector('.message-sender')
    expect(sender?.textContent).toBe('杨佳毅')
    expect(host.querySelector('.message-time')).not.toBeNull()
    unmount()
  })

  it('共享会话中本人消息保持默认蓝色气泡', async () => {
    useSessionStore().upsertSessionEntity(session('88', 3))
    const { host, unmount } = await mount('88', userMessage(2, '我'))
    expect(host.querySelector('.message-bubble')?.classList.contains('shared-other-sender')).toBe(false)
    unmount()
  })

  it('共享会话中其他成员统一用另一种气泡颜色', async () => {
    useSessionStore().upsertSessionEntity(session('88', 3))
    for (const [id, name] of [[7, '毛毛'], [9, '杨佳毅']] as const) {
      const { host, unmount } = await mount('88', userMessage(id, name))
      expect(host.querySelector('.message-bubble')?.classList.contains('shared-other-sender')).toBe(true)
      expect(host.querySelector('.message-sender')?.textContent).toBe(name)
      unmount()
    }
  })

  it('普通会话中他人消息不着色', async () => {
    useSessionStore().upsertSessionEntity(session('2712'))
    const { host, unmount } = await mount('2712')
    expect(host.querySelector('.message-bubble')?.classList.contains('shared-other-sender')).toBe(false)
    unmount()
  })
})
