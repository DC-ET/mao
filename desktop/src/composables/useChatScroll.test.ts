import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, shallowRef } from 'vue'
import { useChatScroll } from './useChatScroll'

// 使用可控布局和帧队列，明确复现 DOM 更新在定位帧之前触发 scroll 的时序。
function setup() {
  let top = 0
  let height = 2000
  let viewport = 500
  const el = {
    get scrollHeight() { return height },
    set scrollHeight(value: number) { height = value },
    get clientHeight() { return viewport },
    set clientHeight(value: number) { viewport = value },
    get scrollTop() { return top },
    set scrollTop(value: number) { top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)) },
  }
  const loadOlder = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
  const scroll = useChatScroll(shallowRef(el as HTMLElement), { loadOlder, canLoadOlder: () => true })
  return { el, loadOlder, ...scroll }
}

// 一帧 = nextTick + 一个 rAF tick。scrollToBottom 内部串了两个 rAF
// （置位 programmatic → 复位），所以「跟底之后」要多推一帧让 programmatic 归位，
// 否则后续 handleScroll 会被 programmatic 守卫挡掉，测不到真实判定。
async function frame() {
  await nextTick()
  await vi.advanceTimersByTimeAsync(16)
}

async function frameSettled() {
  await frame()
  await vi.advanceTimersByTimeAsync(16)
}

/** 模拟滚轮上滑手势：打开手势窗口并立即停止跟随 */
function gestureUp(s: ReturnType<typeof setup>) {
  s.handleWheel({ deltaY: -1 } as WheelEvent)
}

/** 等待跟随调度落地（50ms 最小间隔 + rAF） */
async function settleFollow() {
  await nextTick()
  await vi.advanceTimersByTimeAsync(120)
}

/** 完成一次会话恢复并等 300ms 恢复窗口结束，得到真实收发消息时的稳定态 */
async function settledAtBottom(s: ReturnType<typeof setup>) {
  s.beginRestore()
  s.completeRestore(s.beginRestore())
  await frameSettled()
  await vi.advanceTimersByTimeAsync(400)
  expect(s.el.scrollTop).toBe(1500)
}


function stubResizeObserver() {
  const callbacks: Array<() => void> = []
  class FakeResizeObserver {
    constructor(cb: () => void) { callbacks.push(cb) }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver as unknown as typeof ResizeObserver)
  return {
    trigger() { callbacks.forEach(cb => cb()) },
    restore() { vi.unstubAllGlobals() },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 16))
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('会话切换自动定位', () => {
  it('恢复期布局 scroll 不会误判上滑或触发分页，多次切入均定位到底部', async () => {
    const s = setup()
    for (let i = 0; i < 3; i++) {
      const generation = s.beginRestore()
      s.el.scrollTop = 0
      s.handleScroll()
      expect(s.userScrolledUp.value).toBe(false)
      expect(s.loadOlder).not.toHaveBeenCalled()
      s.completeRestore(generation)
      await frame()
      expect(s.el.scrollTop).toBe(1500)
      await vi.advanceTimersByTimeAsync(400)
    }
  })

  it('历史请求超过 300ms 仍保护恢复，晚到的 Markdown 继续跟随', async () => {
    const s = setup()
    const generation = s.beginRestore()
    s.handleMarkdownRendered()
    await vi.advanceTimersByTimeAsync(1000)
    s.el.scrollHeight = 4000
    s.el.scrollTop = 0
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(false)
    s.completeRestore(generation)
    await frame()
    expect(s.el.scrollTop).toBe(3500)
    await vi.advanceTimersByTimeAsync(500)
    s.el.scrollHeight = 5000
    s.handleMarkdownRendered()
    await frame()
    expect(s.el.scrollTop).toBe(4500)
  })

  it('主动上滑中止跟随，下一次切换重新定位', async () => {
    const s = setup()
    const generation = s.beginRestore()
    s.handleWheel({ deltaY: -10 } as WheelEvent)
    s.el.scrollTop = 600
    s.completeRestore(generation)
    s.handleMarkdownRendered()
    await frame()
    expect(s.el.scrollTop).toBe(600)
    s.completeRestore(s.beginRestore())
    await frame()
    expect(s.el.scrollTop).toBe(1500)
  })

  it('触摸上滑阅读历史也可中止恢复跟随', async () => {
    const s = setup()
    const generation = s.beginRestore()
    s.handleTouchStart({ touches: [{ clientY: 100 }] } as unknown as TouchEvent)
    s.handleTouchMove({ touches: [{ clientY: 150 }] } as unknown as TouchEvent)
    s.el.scrollTop = 600
    s.completeRestore(generation)
    await frame()
    expect(s.el.scrollTop).toBe(600)
  })

  it('旧分页返回不能覆盖新会话位置（包括 A→B→A）', async () => {
    const s = setup()
    let resolve!: (loaded: boolean) => void
    s.loadOlder.mockImplementation(() => new Promise(r => { resolve = r }))
    gestureUp(s)
    s.el.scrollTop = 50
    s.handleScroll()
    expect(s.loadOlder).toHaveBeenCalledOnce()
    s.beginRestore()
    s.completeRestore(s.beginRestore())
    await frame()
    resolve(true)
    await frame()
    expect(s.el.scrollTop).toBe(1500)
  })

  it('正常分页保留顶部偏移，失败时不改位置', async () => {
    const s = setup()
    gestureUp(s)
    s.el.scrollTop = 50
    s.loadOlder.mockImplementation(async () => { s.el.scrollHeight += 1000; return true })
    s.handleScroll()
    await frame()
    expect(s.el.scrollTop).toBe(1050)
    s.el.scrollTop = 50
    s.loadOlder.mockResolvedValue(false)
    s.handleScroll()
    await frame()
    expect(s.el.scrollTop).toBe(50)
  })

  it('旧恢复、旧帧和卸载后回调均失效', async () => {
    const s = setup()
    const old = s.beginRestore()
    s.scrollToBottom()
    s.beginRestore()
    s.completeRestore(old)
    await frame()
    expect(s.el.scrollTop).toBe(0)
    s.scrollToBottom()
    s.dispose()
    await frame()
    expect(s.el.scrollTop).toBe(0)
  })
})

describe('非手势滚动不误判上滑（发送消息时消息区不跳顶）', () => {
  /** 发送消息：QueuePanel 等兄弟面板出现，clientHeight 被压缩而 scrollTop 不变 */
  it('兄弟面板压缩 clientHeight 不停止跟随，仍能定位到底部', async () => {
    const s = setup()
    await settledAtBottom(s)

    // queue_updated → QueuePanel 出现：clientHeight 500 → 300，scrollTop 未变
    s.el.clientHeight = 300
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(false)

    // 后续流式输出仍要跟底
    s.el.scrollHeight = 2400
    s.scrollToBottom()
    await frameSettled()
    expect(s.el.scrollTop).toBe(2100)
    expect(s.userScrolledUp.value).toBe(false)
  })

  it('压缩后距底超过阈值也不误判（队列多条消息的大面板）', async () => {
    const s = setup()
    await settledAtBottom(s)

    // 多条待发送消息：QueuePanel 高达 400px，距底骤增到 400px
    s.el.clientHeight = 100
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(false)
    s.scrollToBottom()
    await frameSettled()
    expect(s.el.scrollTop).toBe(1900)
  })

  it('切回页签：已上滑则写回离开时的位置，隐藏期间清掉的 scrollTop 不触发翻页', async () => {
    const s = setup()
    await settledAtBottom(s)

    gestureUp(s)
    s.el.scrollTop = 400
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(true)

    // KeepAlive 移出文档：高度变 0，浏览器把 scrollTop 清成 0
    s.el.clientHeight = 0
    s.el.scrollTop = 0
    s.handleScroll()
    // 重新插入后、写回前：位置仍是 0，且可能再派发一次 scroll
    s.el.clientHeight = 500
    s.el.scrollTop = 0
    s.handleScroll()
    expect(s.loadOlder).not.toHaveBeenCalled()

    s.restoreAfterActivate()
    await frameSettled()
    expect(s.el.scrollTop).toBe(400)
    expect(s.userScrolledUp.value).toBe(true)

    // 切走期间底部又长出内容：人还停在原来的位置，不被拽下去
    s.el.scrollHeight = 3000
    s.scheduleFollow()
    await settleFollow()
    expect(s.el.scrollTop).toBe(400)

    // 「回到最新」仍无条件贴底
    s.resumeFollow()
    await frameSettled()
    expect(s.userScrolledUp.value).toBe(false)
    expect(s.el.scrollTop).toBe(2500)
  })

  it('写回帧里上滑标记已取消：解除冻结并贴底，后续仍能跟随', async () => {
    const s = setup()
    await settledAtBottom(s)
    gestureUp(s)
    s.el.scrollTop = 400
    s.handleScroll()
    s.el.clientHeight = 0
    s.handleScroll()
    s.el.clientHeight = 500
    s.el.scrollTop = 0

    s.restoreAfterActivate()
    // 等待写回的这一帧里，发送 / 回到最新把上滑标记清掉
    s.userScrolledUp.value = false
    await frameSettled()
    expect(s.el.scrollTop).toBe(1500)

    s.el.scrollHeight = 3000
    s.scheduleFollow()
    await settleFollow()
    expect(s.userScrolledUp.value).toBe(false)
    expect(s.el.scrollTop).toBe(2500)
  })

  it('写回帧里容器不在：解除冻结，之后滑到顶仍能翻更早的历史', async () => {
    let top = 0
    let height = 2000
    let viewport = 500
    const el = {
      get scrollHeight() { return height },
      set scrollHeight(value: number) { height = value },
      get clientHeight() { return viewport },
      set clientHeight(value: number) { viewport = value },
      get scrollTop() { return top },
      set scrollTop(value: number) { top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)) },
    }
    const container = shallowRef<HTMLElement | undefined>(el as HTMLElement)
    const loadOlder = vi.fn<() => Promise<boolean>>().mockResolvedValue(false)
    const s = useChatScroll(container, {
      loadOlder,
      canLoadOlder: () => true,
    })
    s.beginRestore()
    s.completeRestore(s.beginRestore())
    await frameSettled()
    await vi.advanceTimersByTimeAsync(400)

    s.handleWheel({ deltaY: -1 } as WheelEvent)
    el.scrollTop = 400
    s.handleScroll()
    el.clientHeight = 0
    s.handleScroll()
    el.clientHeight = 500
    s.restoreAfterActivate()
    container.value = undefined
    await frameSettled()

    container.value = el as HTMLElement
    el.scrollTop = 0
    s.handleWheel({ deltaY: -1 } as WheelEvent)
    s.handleScroll()
    expect(loadOlder).toHaveBeenCalledOnce()
  })

  it('调用切回写回的当帧不清滚动基准，切走后已排队的写回不再改位置', async () => {
    const s = setup()
    await settledAtBottom(s)

    // 调用当帧：基准还在。若这里就把 lastScrollTop 清成 -1，
    // 手势窗口内视口变矮会被当成「没有基准的远离底部」而停止跟随。
    s.restoreAfterActivate()
    s.handleWheel({ deltaY: 1 } as WheelEvent)
    s.el.clientHeight = 100
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(false)

    s.el.clientHeight = 500
    s.el.scrollHeight = 4000
    s.cancelRestoreAfterActivate()
    await frameSettled()
    expect(s.el.scrollTop).toBe(1500)
  })

  it('切回页签：离开前正在跟随则贴到当前底部（含切走期间新增的内容）', async () => {
    const s = setup()
    await settledAtBottom(s)

    s.el.clientHeight = 0
    s.el.scrollTop = 0
    s.handleScroll()
    s.el.scrollHeight = 4000
    s.el.clientHeight = 500
    s.el.scrollTop = 0
    s.restoreAfterActivate()
    await frameSettled()
    expect(s.userScrolledUp.value).toBe(false)
    expect(s.el.scrollTop).toBe(3500)
  })

  it('resumeFollow 复位上滑并定位到底部（发送消息场景）', async () => {
    const s = setup()
    await settledAtBottom(s)

    // 用户上滑到历史中：内部已停止跟随（边路滚动条隐藏，用户看不出与底部的差距）
    gestureUp(s)
    s.el.scrollTop = 800
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(true)
    s.scrollToBottom()
    await frameSettled()
    expect(s.el.scrollTop).toBe(800)

    // 发送消息 = 显式恢复跟随：必须无条件贴底，不能沿用历史上滑状态
    s.resumeFollow()
    await frameSettled()
    expect(s.userScrolledUp.value).toBe(false)
    expect(s.el.scrollTop).toBe(1500)
  })

  it('resumeFollow 在容器被压扁后仍定位到新的底部', async () => {
    const s = setup()
    await settledAtBottom(s)

    s.el.clientHeight = 300
    gestureUp(s)
    s.el.scrollTop = 800
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(true)

    s.resumeFollow()
    await frameSettled()
    expect(s.el.scrollTop).toBe(1700)
  })

  it('滚动位置未变而距底骤增（面板挤压）不改判，用户主动上滑仍生效', async () => {
    const s = setup()
    await settledAtBottom(s)

    // QueuePanel 出现把 clientHeight 压到 100：scrollTop 未变（1500），距底骤增到 400
    s.el.clientHeight = 100
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(false)
    // 仍能跟底
    s.scrollToBottom()
    await frameSettled()
    expect(s.el.scrollTop).toBe(1900)

    // 用户真的主动上滑：位置向上移动超过容差 → 停止跟随
    gestureUp(s)
    s.el.scrollTop = 1800
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(true)
    s.scrollToBottom()
    await frameSettled()
    expect(s.el.scrollTop).toBe(1800)
  })

  it('容器重建后重新度量，不拿旧容器位置当基准', async () => {
    const s = setup()
    await settledAtBottom(s)

    // 中心态 → 会话态：.messages 销毁重建，scrollTop 从 1500 变为 0
    s.resetScrollBaseline()
    s.el.scrollTop = 0
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(false)
    s.scrollToBottom()
    await frameSettled()
    expect(s.el.scrollTop).toBe(1500)
  })

  it('追加历史后保持阅读位置，不误判为用户上滑', async () => {
    const s = setup()
    await settledAtBottom(s)

    // 用户已上滑到历史中，触发分页
    gestureUp(s)
    s.el.scrollTop = 50
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(true)
    s.loadOlder.mockImplementation(async () => { s.el.scrollHeight += 1000; return true })
    s.handleScroll()
    await frame()
    // prepend 后位置保持：仍在原来的阅读处，不是「跳回顶部」
    expect(s.el.scrollTop).toBe(1050)
    expect(s.userScrolledUp.value).toBe(true)
    // 滚回底部附近应恢复跟随
    s.el.scrollHeight = 3000
    s.el.scrollTop = 2500
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(false)
  })

  it('消息列表被 REST 覆盖塌陷时不停止跟随（发送消息后不跳顶）', async () => {
    const s = setup()
    await settledAtBottom(s)

    // 贴底：scrollTop 1500 = scrollHeight 2000 - clientHeight 500
    // 发送消息后 phase watcher 触发 fetchMessages，roundLimit=5 的 REST 结果
    // 整体覆盖缓存 → 内容塌陷 1000px。浏览器先把 scrollTop 向下钳制到新的
    // 最大可滚动值（2000→1000 时最大值 1500→500），随后才派发 scroll 事件。
    // 关键盲区：塌陷瞬间 lastScrollTop 仍是旧内容下的 1500，钳制后的 500
    // 反而「小于」基准，朴素的方向比较会误判成用户上滑而永久关死跟随。
    s.el.scrollHeight = 1000          // 内容先塌陷（Vue 更新 DOM）
    s.el.scrollTop = 500              // 浏览器同步钳制 scrollTop
    s.handleScroll()                  // 随后派发 scroll 事件
    // 钳制不是用户手势：必须保持跟随
    expect(s.userScrolledUp.value).toBe(false)
    // 后续流式输出仍要跟底
    s.el.scrollHeight = 1400
    s.scrollToBottom()
    await frameSettled()
    expect(s.el.scrollTop).toBe(900)
  })

  it('塌陷后距底仍大于阈值也不误判上滑，主动上滑仍然生效', async () => {
    const s = setup()
    await settledAtBottom(s)

    // 塌陷且下方仍有内容（typing 指示器等）：scrollHeight 2000→1600，
    // 浏览器钳制 scrollTop 到 1100，距底仍 200 ≥ 80。
    s.el.scrollHeight = 1600
    s.el.scrollTop = 1100
    s.handleScroll()
    // 塌陷钳制不得误判为用户上滑，即便距底已超过阈值
    expect(s.userScrolledUp.value).toBe(false)
    s.scrollToBottom()
    await frameSettled()
    expect(s.el.scrollTop).toBe(1100)

    // 无论如何，用户真的主动上滑必须仍然生效
    gestureUp(s)
    s.el.scrollTop = 400
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(true)
    s.scrollToBottom()
    await frameSettled()
    expect(s.el.scrollTop).toBe(400)
  })
})

describe('手势窗口与尺寸驱动', () => {
  it('ResizeObserver 尺寸变化直接驱动贴底（不再依赖 anchor 枚举）', async () => {
    const ro = stubResizeObserver()
    const s = setup()
    try {
      await settledAtBottom(s)
      // 流式内容变高：没有任何 anchor 字段变化，只靠尺寸观察
      s.el.scrollHeight = 2400
      ro.trigger()
      await settleFollow()
      expect(s.el.scrollTop).toBe(1900)
    } finally {
      ro.restore()
    }
  })

  it('容器被压缩（队列 / 审批面板出现）后仍贴到新的底部', async () => {
    const ro = stubResizeObserver()
    const s = setup()
    try {
      await settledAtBottom(s)
      s.el.clientHeight = 300
      ro.trigger()
      await settleFollow()
      expect(s.el.scrollTop).toBe(1700)
    } finally {
      ro.restore()
    }
  })

  it('窗口外的 scroll（布局钳制 / 滚动锚定）不关闭跟随', async () => {
    const s = setup()
    await settledAtBottom(s)
    // 内容变高后浏览器把位置钳制/锚定到中间：没有手势，不得据此停止跟随
    s.el.scrollHeight = 2400
    s.el.scrollTop = 700
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(false)
  })

  it('手势窗口内的上滑仍然立即停止跟随', async () => {
    const s = setup()
    await settledAtBottom(s)
    gestureUp(s)
    s.el.scrollTop = 1200
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(true)
  })

  it('上滑会取消已排队的定位帧，不把正在阅读的用户拽回底部', async () => {
    const ro = stubResizeObserver()
    const s = setup()
    try {
      await settledAtBottom(s)
      s.el.scrollHeight = 2400
      ro.trigger()                                // 内容变高，排入一次定位
      gestureUp(s)                                // 用户在同一帧上滑
      await settleFollow()
      expect(s.userScrolledUp.value).toBe(true)
      expect(s.el.scrollTop).toBe(1500)           // 停在原处，没有被拉到底
    } finally {
      ro.restore()
    }
  })

  it('距底超过两屏时不强行拉回（用户已真正离开底部）', async () => {
    const ro = stubResizeObserver()
    const s = setup()
    try {
      await settledAtBottom(s)
      s.el.scrollHeight = 6000
      s.el.scrollTop = 100
      ro.trigger()
      await settleFollow()
      expect(s.el.scrollTop).toBe(100)
    } finally {
      ro.restore()
    }
  })

  it('定位到历史消息后暂停跟随（搜索跳转不被后续增长拽回）', async () => {
    const s = setup()
    await settledAtBottom(s)
    ;(s.el as unknown as { querySelector: () => null }).querySelector = () => null
    s.scrollToMessage('42')
    await frame()
    expect(s.userScrolledUp.value).toBe(true)
    // 空 id（回到最新的第一步）不得误伤跟随
    s.resumeFollow()
    await frameSettled()
    s.scrollToMessage('')
    expect(s.userScrolledUp.value).toBe(false)
  })

  it('ctrl+wheel（双指缩放）不算上滑', async () => {
    const s = setup()
    await settledAtBottom(s)
    s.handleWheel({ deltaY: -100, ctrlKey: true } as WheelEvent)
    expect(s.userScrolledUp.value).toBe(false)
  })
})

describe('到底后「回到最新」按钮必须消失', () => {
  /** 后面还有未加载轮次的容器：canLoadNewer 恒为 true */
  function setupWithNewer(height: number, viewport: number) {
    let top = 0
    const el = {
      get scrollHeight() { return height },
      set scrollHeight(value: number) { height = value },
      get clientHeight() { return viewport },
      get scrollTop() { return top },
      set scrollTop(value: number) { top = Math.max(0, Math.min(value, Math.max(0, height - viewport))) },
    }
    const loadNewer = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
    const scroll = useChatScroll(shallowRef(el as HTMLElement), {
      loadOlder: vi.fn<() => Promise<boolean>>().mockResolvedValue(false),
      canLoadOlder: () => false,
      loadNewer,
      canLoadNewer: () => true,
    })
    return { el, loadNewer, ...scroll }
  }

  it('触摸惯性滚动落在手势窗口外、滑到底时仍复位跟随', async () => {
    const s = setup()
    await settledAtBottom(s)

    gestureUp(s)
    s.el.scrollTop = 800
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(true)

    // 手机抬手后惯性继续滚：窗口已过（250ms），这些 scroll 只带位置不带手势
    await vi.advanceTimersByTimeAsync(320)
    s.el.scrollTop = 1500
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(false)
  })

  it('内容不足一屏时上滑手势不点亮按钮（没有 scroll 可用来复位）', async () => {
    const s = setup()
    s.el.scrollHeight = 400
    expect(s.el.clientHeight).toBe(500)

    gestureUp(s)
    expect(s.userScrolledUp.value).toBe(false)
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(false)
  })

  it('内容收缩到不足一屏（折叠执行步骤 / 队列面板收起）时复位正在显示的按钮', async () => {
    const ro = stubResizeObserver()
    const s = setup()
    try {
      await settledAtBottom(s)
      gestureUp(s)
      s.el.scrollTop = 800
      s.handleScroll()
      expect(s.userScrolledUp.value).toBe(true)

      s.el.scrollHeight = 400
      ro.trigger()
      expect(s.userScrolledUp.value).toBe(false)
    } finally {
      ro.restore()
    }
  })

  it('后面还有未加载的轮次时，滚到当前窗口底部不算到底', async () => {
    const s = setupWithNewer(2000, 500)
    s.loadNewer.mockImplementation(async () => false)
    s.handleWheel({ deltaY: -1 } as WheelEvent)
    s.el.scrollTop = 1500
    s.handleScroll()
    await Promise.resolve()
    // 当前的「底」只是已加载窗口的底，会话真正的末尾还没到，不能复位
    expect(s.userScrolledUp.value).toBe(true)
  })
})

describe('内容塌陷（折叠执行步骤）', () => {
  it('步骤整段隐藏、scrollTop 被钳制到新底部：恢复跟随，不误判上滑', async () => {
    const s = setup()
    await settledAtBottom(s)

    // 用户上滑到历史中阅读
    gestureUp(s)
    s.el.scrollTop = 800
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(true)

    // 折叠历史步骤：内容 2000→900，浏览器把 scrollTop 钳制到 400。
    // 验证即便没有显式 pauseFollow，塌陷钳制也不会被误判成用户上滑而永久关死跟随。
    s.el.scrollHeight = 900
    s.el.scrollTop = 400
    s.handleScroll()
    // 钳制后视口就在新的底部：塌陷是布局产物，恢复跟随
    expect(s.userScrolledUp.value).toBe(false)
  })

  it('塌陷后视口离新底部仍远：保持上滑态，不误恢复跟随', async () => {
    const s = setup()
    await settledAtBottom(s)

    gestureUp(s)
    s.el.scrollTop = 300
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(true)

    // 塌陷但视口仍在中部（下方还有更多内容）
    s.el.scrollHeight = 1500
    s.el.scrollTop = 200
    s.handleScroll()
    expect(s.userScrolledUp.value).toBe(true)
  })
})

describe('历史定位窗口向后翻页', () => {
  function setupNewer(height: number, viewport: number) {
    let top = 0
    const el = {
      get scrollHeight() { return height },
      set scrollHeight(value: number) { height = value },
      get clientHeight() { return viewport },
      get scrollTop() { return top },
      set scrollTop(value: number) { top = Math.max(0, Math.min(value, Math.max(0, height - viewport))) },
    }
    const loadNewer = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
    const scroll = useChatScroll(shallowRef(el as HTMLElement), {
      loadOlder: vi.fn<() => Promise<boolean>>().mockResolvedValue(false),
      canLoadOlder: () => false,
      loadNewer,
      canLoadNewer: () => true,
    })
    return { el, loadNewer, ...scroll }
  }

  it('滚到底部加载后续轮次，并且不恢复跟随', async () => {
    const s = setupNewer(2000, 500)
    s.loadNewer.mockImplementation(async () => false)
    s.handleWheel({ deltaY: -1 } as WheelEvent)
    s.el.scrollTop = 1500
    s.handleScroll()
    await Promise.resolve()
    expect(s.loadNewer).toHaveBeenCalledOnce()
    expect(s.userScrolledUp.value).toBe(true)
  })

  it('内容不满一屏时向下滚轮也会加载后续轮次', async () => {
    const s = setupNewer(200, 500)
    s.loadNewer.mockImplementation(async () => false)
    s.handleWheel({ deltaY: 1 } as WheelEvent)
    await Promise.resolve()
    expect(s.loadNewer).toHaveBeenCalledOnce()
  })

  it('视口下方不足一屏时连续补页，达到上限后停止', async () => {
    const s = setupNewer(200, 500)
    s.prefetchNewer()
    for (let i = 0; i < 8; i++) await Promise.resolve()
    expect(s.loadNewer).toHaveBeenCalledTimes(5)
  })

  it('补上后续轮次时如果视口被粘到底部，拉回加载前的位置', async () => {
    const s = setupNewer(2000, 500)
    s.handleWheel({ deltaY: -1 } as WheelEvent)
    s.el.scrollTop = 1400
    let jumped = false
    s.loadNewer.mockImplementation(async () => {
      if (jumped) return false
      jumped = true
      s.el.scrollHeight += 3000
      s.el.scrollTop = s.el.scrollHeight - s.el.clientHeight
      return true
    })
    s.handleScroll()
    for (let i = 0; i < 4; i++) await nextTick()
    expect(s.el.scrollTop).toBe(1400)
    expect(s.userScrolledUp.value).toBe(true)
  })
})

/**
 * 视口顶上那条的文档坐标是 contentY，滚到 scrollTop 后它在视口里的位置是 contentY - scrollTop。
 * 上方插入内容只增加 contentY；锚点补偿应该把 scrollTop 加上同样的量。
 */
function setupPinned() {
  let scrollTop = 40
  let scrollHeight = 2000
  const clientHeight = 500
  let contentY = 48
  // 执行端提示条排在消息前面，上拉插入不会推动它。锚点必须落到后面那条消息上。
  const chrome = {
    isConnected: true,
    classList: { contains: (name: string) => name === 'local-target-banner' },
    getBoundingClientRect() {
      return { top: 0, bottom: 32, left: 0, right: 0, width: 0, height: 32, x: 0, y: 0, toJSON() { return {} } }
    },
  }
  const anchor = {
    isConnected: true,
    getBoundingClientRect() {
      const top = contentY - scrollTop
      return { top, bottom: top + 180, left: 0, right: 0, width: 0, height: 180, x: 0, y: top, toJSON() { return {} } }
    },
  }
  const el = {
    children: [chrome, anchor],
    contains(node: unknown) { return node === anchor },
    getBoundingClientRect() {
      return { top: 0, bottom: clientHeight, left: 0, right: 0, width: 0, height: clientHeight, x: 0, y: 0, toJSON() { return {} } }
    },
    get scrollHeight() { return scrollHeight },
    set scrollHeight(value: number) { scrollHeight = value },
    clientHeight,
    get scrollTop() { return scrollTop },
    set scrollTop(value: number) {
      scrollTop = Math.max(0, Math.min(value, scrollHeight - clientHeight))
    },
  }
  const loadOlder = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
  const scroll = useChatScroll(shallowRef(el as unknown as HTMLElement), { loadOlder, canLoadOlder: () => true })
  return {
    el,
    loadOlder,
    growAbove(px: number) {
      contentY += px
      scrollHeight += px
    },
    ...scroll,
  }
}

describe('上拉历史后正文异步撑高仍停在原处', () => {
  it('Markdown 和高亮把上方撑高后，视口仍停在翻页前那一条', async () => {
    const ro = stubResizeObserver()
    try {
      const s = setupPinned()
      await nextTick()
      s.handleWheel({ deltaY: -1 } as WheelEvent)
      s.loadOlder.mockImplementation(async () => {
        s.growAbove(120)
        return true
      })
      s.handleScroll()
      await frame()
      // 空壳先插入：先补这一截，人还看着原来的那条
      expect(s.el.scrollTop).toBe(160)

      s.growAbove(900)
      s.handleMarkdownRendered()
      expect(s.el.scrollTop).toBe(1060)

      // 图片再把上方撑高，ResizeObserver 同样拉回
      s.growAbove(300)
      ro.trigger()
      expect(s.el.scrollTop).toBe(1360)

      // 接缝下方变高不动阅读位置
      s.el.scrollHeight += 400
      s.handleMarkdownRendered()
      expect(s.el.scrollTop).toBe(1360)
    } finally {
      ro.restore()
    }
  })

  it('仍停在接缝附近时，中间的小幅滚动会保留，随后的撑高按新位置补', async () => {
    const s = setupPinned()
    await nextTick()
    s.handleWheel({ deltaY: -1 } as WheelEvent)
    s.loadOlder.mockImplementation(async () => {
      s.growAbove(120)
      return true
    })
    s.handleScroll()
    await frame()
    expect(s.el.scrollTop).toBe(160)

    s.handleWheel({ deltaY: -5 } as WheelEvent)
    s.el.scrollTop = 140
    s.handleScroll()
    s.growAbove(500)
    s.handleMarkdownRendered()
    expect(s.el.scrollTop).toBe(640)
  })

  it('滚回更新的消息后，上方再撑高不再拽动视口', async () => {
    const s = setupPinned()
    await nextTick()
    s.handleWheel({ deltaY: -1 } as WheelEvent)
    s.loadOlder.mockImplementation(async () => {
      s.growAbove(120)
      return true
    })
    s.handleScroll()
    await frame()

    s.handleWheel({ deltaY: 30 } as WheelEvent)
    s.el.scrollTop = 400
    s.handleScroll()
    s.growAbove(900)
    s.handleMarkdownRendered()
    expect(s.el.scrollTop).toBe(400)
  })

  it('这一页没加载到内容时不改位置', async () => {
    const s = setupPinned()
    await nextTick()
    s.handleWheel({ deltaY: -1 } as WheelEvent)
    s.loadOlder.mockResolvedValue(false)
    s.handleScroll()
    await frame()
    expect(s.el.scrollTop).toBe(40)
  })
})
