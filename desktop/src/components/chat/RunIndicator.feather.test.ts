// @vitest-environment jsdom
/**
 * 执行状态行的等待指示（2026-12-10；2026-12-11 羽毛改为 sprite 单图）：
 * 羽毛走笔 16 帧横向 sprite + `background-position` `steps(16)`，文字流光同为 1.6s 周期。
 *
 * 为什么不再逐帧换 `background-image`：安卓 WebView 上每 100ms 换一张 PNG 会
 * 因重新解码/重传纹理而周期性闪白（瞬时透出页面底色）。合成单张 sprite 后只解码
 * 一次，动画只挪 `background-position`，白闪消失。
 *
 * 回归锁定：
 * 1. 只请求一张 sprite，路径走 BASE_URL；未加载完/失败都退回 CSS 省略号点；
 * 2. 退回点必须在文字右侧（order），不能跑到文字前面；
 * 3. 羽毛走笔用 background-position + steps(16)，组件内不再有逐帧 url 拼接 / setInterval；
 * 4. 减弱动态下羽毛停在精灵图第 0 格、流光不跑。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createApp, h, nextTick } from 'vue'
import RunIndicator from './RunIndicator.vue'

/** jsdom 不注入 scoped CSS，样式断言改为读源码。vitest 根 = desktop/。 */
const SFC_SOURCE = readFileSync(resolve(process.cwd(), 'src/components/chat/RunIndicator.vue'), 'utf8')

/** 取首个 `selector { ... }` 块（不处理嵌套，仅用于无嵌套的样式规则） */
function cssBlock(selector: string): string {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = SFC_SOURCE.match(new RegExp(`${esc}\\s*\\{([^}]*)\\}`))
  return m?.[1] ?? ''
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

async function loadSprite() {
  for (const img of images) img.onload?.()
  await nextTick()
}

beforeEach(() => {
  images = []
  vi.stubGlobal('Image', ImageStub)
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('羽毛 sprite 加载', () => {
  it('只请求一张 sprite，路径走 BASE_URL', () => {
    mountIndicator()
    expect(images).toHaveLength(1)
    expect(images[0].src).toContain('run-feather/sprite.png')
  })

  it('sprite 未加载完时先显示退回点，且点在文字右侧', async () => {
    const { el } = mountIndicator()
    await nextTick()
    expect(el.querySelector('.run-feather')).toBeNull()
    const ell = el.querySelector('.run-ellipsis')
    expect(ell).not.toBeNull()
    expect(ell!.querySelectorAll('i')).toHaveLength(3)
    // 模板里三点在文字前，靠 order:1 翻到后面；jsdom 不注入 scoped CSS，用源码断言
    const row = el.querySelector('.run-indicator-row')!
    const kids = [...row.children].map(c => c.className)
    expect(kids).toEqual(['run-ellipsis', 'run-indicator-text'])
    expect(cssBlock('.run-ellipsis')).toMatch(/order:\s*1/)
  })

  it('sprite 加载成功后启用羽毛并隐藏退回点', async () => {
    const { el } = mountIndicator()
    await nextTick()
    await loadSprite()
    const fe = el.querySelector('.run-feather') as HTMLElement
    expect(fe).not.toBeNull()
    expect(fe.style.backgroundImage).toContain('run-feather/sprite.png')
    expect(el.querySelector('.run-ellipsis')).toBeNull()
  })

  it('sprite 加载失败时保持退回点，不出现羽毛', async () => {
    const { el } = mountIndicator()
    await nextTick()
    for (const img of images) img.onerror?.()
    await nextTick()
    expect(el.querySelector('.run-feather')).toBeNull()
    expect(el.querySelector('.run-ellipsis')).not.toBeNull()
  })
})

describe('走笔与减弱动态（CSS 层）', () => {
  it('羽毛用 background-position + steps(16) 播放，不再逐帧换 background-image', () => {
    const feather = cssBlock('.run-feather')
    expect(feather).toMatch(/background-position:\s*0 0/)
    expect(feather).toMatch(/background-size:\s*288px 18px/)
    expect(feather).toMatch(/animation:\s*run-feather-walk[^;]*steps\(16\)/)
    // 反向锁死旧实现：组件内不应再有逐帧帧地址拼接或定时器
    expect(SFC_SOURCE).not.toContain('f${i}.png')
    expect(SFC_SOURCE).not.toContain('setInterval')
  })

  it('精灵图 16 帧 × 18px：整图 288px 宽，关键帧位移到 -288px', () => {
    expect(SFC_SOURCE).toMatch(/@keyframes\s+run-feather-walk\s*\{[\s\S]*?-288px/)
    expect(SFC_SOURCE).toMatch(/background-size:\s*288px 18px/)
  })

  it('减弱动态下羽毛停在精灵图第 0 格、流光不跑', () => {
    const media = SFC_SOURCE.slice(SFC_SOURCE.indexOf('prefers-reduced-motion: reduce'))
    expect(media).toContain('.run-feather')
    expect(media).toMatch(/animation:\s*none/)
    expect(media).toMatch(/background-position:\s*0 0/)
    expect(media).toContain('.run-indicator-text')
  })
})
