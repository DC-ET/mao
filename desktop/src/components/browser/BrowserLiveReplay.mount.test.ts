// @vitest-environment jsdom
/**
 * BrowserLiveReplay 组件挂载回归（2026-11-28 线上「暂无历史回放」根因）：
 * 列表装配 watch 的 immediate 首跑会同步调 backToList()，其赋值涉及播放器区
 * currentIdx / frameCache / drawTarget / pendingImage 等 let/const 绑定——watch 若
 * 写在这些声明之前，首跑即 TDZ ReferenceError；Vue 只把 watch 回调错误吞进
 * errorHandler / 控制台，组件照常渲染但 loadList 永不执行，回放列表恒空
 * （直播 Tab 与设置页「播放」两处入口全断）。本用例真实挂载组件，断言：
 * 无错误抛出 + provider.list 被调用 + 场次行渲染。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import { createPinia } from 'pinia'
import BrowserLiveReplay from './BrowserLiveReplay.vue'
import type { BrowserReplayProvider } from '../../composables/browserReplayProvider'
import type { ReplaySummary } from '@mao/contracts'

const listMock = vi.fn<() => Promise<ReplaySummary[]>>()
const providerMock = vi.fn<() => BrowserReplayProvider | null>(() => ({
  list: (...args: Parameters<typeof listMock>) => listMock(...args),
  timeline: vi.fn(),
  frame: vi.fn(),
}))
vi.mock('../../composables/browserReplayProvider', () => ({
  createBrowserReplayProvider: (...args: Parameters<typeof providerMock>) => providerMock(...args),
}))

const summary: ReplaySummary = {
  liveId: 'L1795837671010',
  startedAt: 1795837671010,
  endedAt: 1795837953115,
  frameCount: 141,
  durationMs: 282105,
  approxBytes: 3518089,
  truncated: false,
}

async function flushMicrotasks() {
  await nextTick()
  await new Promise((r) => setTimeout(r, 0))
  await nextTick()
}

describe('BrowserLiveReplay 挂载（TDZ 回归，2026-11-28）', () => {
  beforeEach(() => {
    listMock.mockReset()
  })

  it('immediate watch 不抛 TDZ：挂载即拉列表并渲染场次行', async () => {
    listMock.mockResolvedValue([summary])
    const errors: unknown[] = []
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({ render: () => h(BrowserLiveReplay, { sessionId: 11 }) })
    app.use(createPinia())
    app.config.errorHandler = (e) => { errors.push(e) }
    app.mount(host)
    await flushMicrotasks()

    expect(errors).toEqual([])
    expect(listMock).toHaveBeenCalledWith(11)
    expect(host.textContent).toContain('141 帧')
    expect(host.textContent).not.toContain('暂无历史回放')

    app.unmount()
    host.remove()
  })

  it('provider 为 null（LOCAL 不可见）时同样不抛错、不拉列表', async () => {
    providerMock.mockReturnValueOnce(null)
    const errors: unknown[] = []
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({ render: () => h(BrowserLiveReplay, { sessionId: 12 }) })
    app.use(createPinia())
    app.config.errorHandler = (e) => { errors.push(e) }
    app.mount(host)
    await flushMicrotasks()

    expect(errors).toEqual([])
    expect(listMock).not.toHaveBeenCalled()

    app.unmount()
    host.remove()
  })
})
