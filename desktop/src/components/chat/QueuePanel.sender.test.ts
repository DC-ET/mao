// @vitest-environment jsdom
/** 队列入队人只在共享会话展示。 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'

vi.mock('../../utils/theme', () => ({ useTheme: () => ({ isDark: { value: false } }) }))

import QueuePanel from './QueuePanel.vue'
import { useSessionStore } from '../../stores/session'
import type { Session } from '../../stores/session/types'

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeAll(() => {
  ;(globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver ??= ResizeObserverStub
})

beforeEach(() => {
  document.body.innerHTML = ''
  setActivePinia(createPinia())
})

function session(id: string, sharedWorkspaceId?: number | null): Session {
  return {
    id,
    agentId: '1',
    agentName: '编码',
    title: '寒暄',
    executionMode: 'CLOUD',
    status: 'ACTIVE',
    phase: 'RUNNING',
    createdAt: '2026-12-24T15:48:00',
    updatedAt: '2026-12-24T15:48:00',
    messageCount: 1,
    elapsedMs: 0,
    running: true,
    sharedWorkspaceId: sharedWorkspaceId ?? null,
  }
}

async function mount(sessionId: string): Promise<{ host: HTMLElement; unmount: () => void }> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () => h(QueuePanel as never, { sessionId } as never),
  })
  app.use(ElementPlus)
  app.config.warnHandler = () => {}
  app.mount(host)
  await nextTick()
  await nextTick()
  return { host, unmount: () => app.unmount() }
}

describe('QueuePanel 入队人', () => {
  it('普通会话队列不显示入队人', async () => {
    const store = useSessionStore()
    store.upsertSessionEntity(session('2712'))
    store.setQueueMessages('2712', [{
      id: 'q1',
      sessionId: '2712',
      content: '下一句',
      createdAt: '2026-12-24 15:49:00',
      sortOrder: 0,
      userName: '杨佳毅',
    }] as never)
    const { host, unmount } = await mount('2712')
    expect(host.querySelector('.queue-user')).toBeNull()
    expect(host.textContent).toContain('下一句')
    expect(host.textContent).not.toContain('杨佳毅')
    unmount()
  })

  it('共享会话队列显示入队人', async () => {
    const store = useSessionStore()
    store.upsertSessionEntity(session('88', 3))
    store.setQueueMessages('88', [{
      id: 'q1',
      sessionId: '88',
      content: '下一句',
      createdAt: '2026-12-24 15:49:00',
      sortOrder: 0,
      userName: '杨佳毅',
    }] as never)
    const { host, unmount } = await mount('88')
    expect(host.querySelector('.queue-user')?.textContent).toBe('杨佳毅')
    unmount()
  })
})
