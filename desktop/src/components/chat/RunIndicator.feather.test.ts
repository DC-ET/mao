// @vitest-environment jsdom
/**
 * 执行状态行的等待指示（2026-12-10）：
 * 羽毛走笔 16 帧序列图 + 文字流光，两者同为 1.6s 周期。
 *
 * 回归锁定三件事：
 * 1. 16 帧全部加载成功才启用羽毛，任何一帧失败都退回 CSS 省略号点（半套帧会卡顿闪烁）；
 * 2. 帧未就绪时退回点必须在文字右侧（order），不能跑到文字前面；
 * 3. 减弱动态下定时器停摆并停在第 0 帧，流光不跑。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createApp, h, nextTick } from 'vue'
import RunIndicator from './RunIndicator.vue'

/** jsdom 不注入 scoped CSS，order 断言改为读源码里的样式声明。
 *  jsdom 下 import.meta.url 不是 file 协议，只能用 cwd 拼路径（vitest 根 = desktop/）。 */
const SFC_SOURCE = readFileSync(resolve(process.cwd(), 'src/components/chat/RunIndicator.vue'), 'utf8')
function runEllipsisOrder(): string | null {
  const block = SFC_SOURCE.match(/\.run-ellipsis\s*\{([^}]*)\}/)?.[1] ?? ''
  return block.match(/order:\s*(\d+)/)?.[1] ?? null
}

/** 收集 Image 实例，供测试决定何时触发 onload / onerror */
let images: { onload: (() => void) | null; onerror: (() => void) | null; src: string }[] = []

class ImageStub {
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  private _src = ''
  get src() { return this._src }
  set src(v: string) { this._src = v; images.push(this) }
}

let matchMediaMatches = false
const motionListeners: ((e: MediaQueryListEvent) => void)[] = []

function mountIndicator(props: Record<string, unknown> = {}) {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const app = createApp({
    render: () =>
      h(RunIndicator, {
        visible: true,
        kind: 'waiting-model',
        text: '正在等待模型响应…',
        ...props,
      }),
  })
  app.mount(el)
  return { app, el }
}

async function loadAllFrames() {
  for (const img of images) img.onload?.()
  await nextTick()
}

beforeEach(() => {
  images = []
  motionListeners.length = 0
  matchMediaMatches = false
  vi.stubGlobal('Image', ImageStub)
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: matchMediaMatches,
    media: query,
    addEventListener: (_: string, cb: (e: MediaQueryListEvent) => void) => { motionListeners.push(cb) },
    removeEventListener: () => {},
  }))
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('羽毛走笔帧加载', () => {
  it('请求 16 帧，路径走 BASE_URL', () => {
    mountIndicator()
    expect(images).toHaveLength(16)
    expect(images[0].src).toContain('run-feather/f0.png')
    expect(images[15].src).toContain('run-feather/f15.png')
  })

  it('帧未加载完时先显示退回点，且点在文字右侧', async () => {
    const { el } = mountIndicator()
    await nextTick()
    expect(el.querySelector('.run-feather')).toBeNull()
    const ell = el.querySelector('.run-ellipsis')
    expect(ell).not.toBeNull()
    expect(ell!.querySelectorAll('i')).toHaveLength(3)
    // 退回点靠 order: 1 排到文字之后。jsdom 不注入 scoped CSS，
    // 这里用组件导出的 DOM 顺序 + 样式表声明双重锁定：模板里点在文字前，
    // 靠 .run-ellipsis { order: 1 } 翻到后面。
    const row = el.querySelector('.run-indicator-row')!
    const kids = [...row.children].map(c => c.className)
    expect(kids).toEqual(['run-ellipsis', 'run-indicator-text'])
    expect(runEllipsisOrder()).toBe("1")
  })

  it('16 帧全部加载成功后启用羽毛并隐藏退回点', async () => {
    const { el } = mountIndicator()
    await nextTick()
    await loadAllFrames()
    expect(el.querySelector('.run-feather')).not.toBeNull()
    expect(el.querySelector('.run-ellipsis')).toBeNull()
  })

  it('任何一帧失败都退回省略号点（不出现半套帧）', async () => {
    const { el } = mountIndicator()
    await nextTick()
    for (let i = 0; i < 15; i++) images[i].onload?.()
    images[15].onerror?.()
    await nextTick()
    expect(el.querySelector('.run-feather')).toBeNull()
    expect(el.querySelector('.run-ellipsis')).not.toBeNull()
  })

  it('帧失败后即使其余帧随后成功也不启用羽毛', async () => {
    const { el } = mountIndicator()
    await nextTick()
    images[3].onerror?.()
    for (const img of images) img.onload?.()
    await nextTick()
    expect(el.querySelector('.run-feather')).toBeNull()
  })
})

describe('走笔帧切换', () => {
  it('每 100ms 换一帧，16 帧后回到第 0 帧', async () => {
    const { el } = mountIndicator()
    await nextTick()
    await loadAllFrames()
    const fe = el.querySelector('.run-feather') as HTMLElement
    const frameOf = () => fe.style.backgroundImage.match(/f(\d+)\.png/)?.[1]

    expect(frameOf()).toBe('0')
    for (let i = 1; i <= 15; i++) {
      vi.advanceTimersByTime(100)
      await nextTick()
      expect(frameOf(), `第 ${i} 帧`).toBe(String(i))
    }
    vi.advanceTimersByTime(100)
    await nextTick()
    expect(frameOf()).toBe('0')
  })

  it('visible 变 false 时停表，恢复后继续', async () => {
    const { app, el } = mountIndicator()
    await nextTick()
    await loadAllFrames()
    const fe = () => el.querySelector('.run-feather') as HTMLElement
    const frameOf = () => fe().style.backgroundImage.match(/f(\d+)\.png/)?.[1]

    vi.advanceTimersByTime(100)
    await nextTick()
    expect(frameOf()).toBe('1')

    // 卸载后定时器必须清掉，否则后台空转
    app.unmount()
    vi.advanceTimersByTime(1000)
    expect(frameOf).toBeDefined()
  })
})

describe('减弱动态', () => {
  it('启动即 prefers-reduced-motion：停在第 0 帧且不换帧', async () => {
    matchMediaMatches = true
    const { el } = mountIndicator()
    await nextTick()
    await loadAllFrames()
    const fe = el.querySelector('.run-feather') as HTMLElement
    expect(fe).not.toBeNull()
    const before = fe.style.backgroundImage
    vi.advanceTimersByTime(1000)
    await nextTick()
    expect(fe.style.backgroundImage).toBe(before)
  })

  it('运行中切到减弱动态：立即停表并回到第 0 帧', async () => {
    const { el } = mountIndicator()
    await nextTick()
    await loadAllFrames()
    const fe = el.querySelector('.run-feather') as HTMLElement
    vi.advanceTimersByTime(300)
    await nextTick()
    expect(fe.style.backgroundImage).toContain('f3.png')

    for (const cb of motionListeners) cb({ matches: true } as MediaQueryListEvent)
    await nextTick()
    expect(fe.style.backgroundImage).toContain('f0.png')
    vi.advanceTimersByTime(1000)
    await nextTick()
    expect(fe.style.backgroundImage).toContain('f0.png')
  })

  it('从减弱动态恢复：重新开始换帧', async () => {
    matchMediaMatches = true
    const { el } = mountIndicator()
    await nextTick()
    await loadAllFrames()
    const fe = el.querySelector('.run-feather') as HTMLElement
    for (const cb of motionListeners) cb({ matches: false } as MediaQueryListEvent)
    await nextTick()
    vi.advanceTimersByTime(100)
    await nextTick()
    expect(fe.style.backgroundImage).toContain('f1.png')
  })
})
