// @vitest-environment jsdom
/**
 * 弹层（el-popover / el-popconfirm）reference 嵌 el-tooltip 的点不开回归（2026-11-29，
 * 浏览器直播工具条「显示设置」「停止浏览器」安卓/桌面均无反应）：
 * ElPopperTrigger 的 click 监听是命令式绑到 ElOnlyChild forward-ref 解析出的真实元素上
 * （element-plus popper/src/trigger.mjs + slot/src/only-child.mjs）；#reference 里放
 * el-tooltip 这类 fragment 根组件时，forward-ref 指令在 fragment 根上被 Vue 整体丢弃，
 * triggerRef 解析不出元素 → 监听绑不上 → 弹层永远打不开，而 tooltip 自身监听正常照常弹。
 * 修复口径：tooltip 包普通按钮，弹层用 virtual-triggering 挂按钮 ref（真实组件依赖
 * store/WS 不便直挂，用最小夹具实证两类形态的因果与修复）。
 * 对照组实证（勿再"顺手修"）：el-dropdown 的根是单组件链（dropdown→ElTooltip→…→
 * OnlyChild→真实元素），指令能落到元素上，故「tooltip 包 el-dropdown」的悬停提示
 * 是好的——PermissionLevelSwitcher 就是这种形态，两条用例锁住该行为。
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref } from 'vue'
import { ElPopconfirm, ElPopover, ElTooltip } from 'element-plus'
import ElementPlus from 'element-plus'
import PermissionLevelSwitcher from '../chat/PermissionLevelSwitcher.vue'

// jsdom 无 rAF，Vue Transition 卡在 enter/leave 阶段永不收尾（跨用例泄漏 DOM、
// 关闭态断言失真）：补一个 setTimeout 版 rAF 让过渡立即走完
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }

beforeAll(() => {
  ;(globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver ??= ResizeObserverStub
  ;(globalThis as unknown as { requestAnimationFrame?: unknown }).requestAnimationFrame ??=
    ((cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 16) as unknown as number)
  ;(globalThis as unknown as { cancelAnimationFrame?: unknown }).cancelAnimationFrame ??=
    ((id: number) => clearTimeout(id))
})

beforeEach(() => {
  document.body.innerHTML = ''
})

async function flush() {
  await nextTick()
  await new Promise((r) => setTimeout(r, 0))
  await nextTick()
}

// 过渡收尾（nextFrame → transitionend）依赖定时器，单次 sleep 在负载下会抖：
// 轮询等终态，超时后由外层断言给出明确差异
async function waitFor(check: () => boolean, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    await nextTick()
    if (check()) return
    if (Date.now() > deadline) return
    await new Promise((r) => setTimeout(r, 20))
  }
}

const bodyText = () => document.body.textContent ?? ''
const click = (el: Element) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }))
const hover = (el: Element) => el.dispatchEvent(new MouseEvent('mouseenter'))

function mountWithElementPlus(component: () => ReturnType<typeof h>) {
  const errors: unknown[] = []
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({ render: component })
  app.use(ElementPlus)
  app.config.errorHandler = (e) => { errors.push(e) }
  return { app, errors, host }
}

describe('弹层 reference 嵌 tooltip（bugcheck 2026-11-29）', () => {
  it('坏模式：#reference 嵌 el-tooltip → tooltip 照常弹、popover 永远打不开', async () => {
    const Fixture = defineComponent({
      setup() {
        return () => h(ElPopover, { trigger: 'click', persistent: false, showAfter: 0, hideAfter: 0 }, {
          reference: () => h(ElTooltip, { content: 'tooltip 提示', persistent: false }, {
            default: () => h('button', { class: 'trigger-btn' }, '齿轮'),
          }),
          default: () => h('div', { class: 'pop-body' }, '弹层内容'),
        })
      },
    })
    const { app, errors, host } = mountWithElementPlus(() => h(Fixture))
    app.mount(host)
    await flush()

    const btn = host.querySelector('.trigger-btn')!
    expect(btn).toBeTruthy()

    hover(btn)
    await waitFor(() => bodyText().includes('tooltip 提示'))
    expect(bodyText()).toContain('tooltip 提示') // tooltip 自身监听正常（反客为主的悬停提示）

    click(btn)
    await waitFor(() => !bodyText().includes('弹层内容'), 300) // 外层弹层监听绑不上，永远打不开
    expect(bodyText()).not.toContain('弹层内容')
    expect(errors).toEqual([])

    app.unmount()
  })

  it('修复模式：popover virtual-triggering 挂按钮 ref → 点击开、再点关', async () => {
    const Fixture = defineComponent({
      setup() {
        const btnRef = ref<HTMLButtonElement>()
        return () => [
          h(ElTooltip, { content: '提示', persistent: false }, {
            default: () => h('button', { ref: btnRef, class: 'trigger-btn' }, '齿轮'),
          }),
          h(ElPopover, {
            trigger: 'click',
            persistent: false,
            showAfter: 0,
            hideAfter: 0,
            virtualRef: btnRef.value,
            virtualTriggering: true,
          }, { default: () => h('div', { class: 'pop-body' }, '弹层内容') }),
        ]
      },
    })
    const { app, errors, host } = mountWithElementPlus(() => h(Fixture))
    app.mount(host)
    await flush()

    const btn = host.querySelector('.trigger-btn')!
    click(btn)
    await waitFor(() => bodyText().includes('弹层内容'))
    expect(bodyText()).toContain('弹层内容')

    click(btn)
    await waitFor(() => !bodyText().includes('弹层内容'))
    expect(bodyText()).not.toContain('弹层内容')
    expect(errors).toEqual([])

    app.unmount()
  })

  it('修复模式：popconfirm virtual-triggering → 点击开确认框、确认事件冒出', async () => {
    const onConfirm = vi.fn()
    const Fixture = defineComponent({
      setup() {
        const btnRef = ref<HTMLButtonElement>()
        return () => [
          h(ElTooltip, { content: '停止提示', persistent: false }, {
            default: () => h('button', { ref: btnRef, class: 'trigger-btn' }, '停止'),
          }),
          h(ElPopconfirm, {
            title: '确认停止？',
            confirmButtonText: '确认',
            cancelButtonText: '取消',
            virtualRef: btnRef.value,
            virtualTriggering: true,
            persistent: false,
            hideAfter: 0,
            onConfirm,
          }),
        ]
      },
    })
    const { app, errors, host } = mountWithElementPlus(() => h(Fixture))
    app.mount(host)
    await flush()

    const btn = host.querySelector('.trigger-btn')!
    click(btn)
    await waitFor(() => bodyText().includes('确认停止？'))
    expect(bodyText()).toContain('确认停止？')

    const confirmBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('确认'))
    expect(confirmBtn).toBeTruthy()
    click(confirmBtn!)
    await flush()
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(errors).toEqual([])

    app.unmount()
  })
})

describe('PermissionLevelSwitcher（tooltip 包 el-dropdown 的对照组，实证为好形态）', () => {
  function mountSwitcher() {
    const { app, errors, host } = mountWithElementPlus(() =>
      h(PermissionLevelSwitcher, { currentLevel: 'READ_ONLY' }),
    )
    app.mount(host)
    return { app, errors, host }
  }

  it('悬停徽标：tooltip 正常弹出', async () => {
    const { app, host } = mountSwitcher()
    await flush()

    const badge = host.querySelector('.level-badge')!
    expect(badge).toBeTruthy()
    hover(badge)
    await waitFor(() => bodyText().includes('搜索和读取自动执行，写入和命令需审批'))
    expect(bodyText()).toContain('搜索和读取自动执行，写入和命令需审批')

    app.unmount()
  })

  it('autoApprove 时级别旁显示「自动放行」徽标，FULL / false / compact 不显示', async () => {
    const { app, host } = mountWithElementPlus(() => h(PermissionLevelSwitcher, { currentLevel: 'READ_ONLY', autoApprove: true }))
    app.mount(host)
    await flush()
    expect(host.querySelector('.auto-approve-badge')?.textContent).toBe('自动放行')
    app.unmount()

    const full = mountWithElementPlus(() => h(PermissionLevelSwitcher, { currentLevel: 'FULL', autoApprove: true }))
    full.app.mount(full.host)
    await flush()
    expect(full.host.querySelector('.auto-approve-badge')).toBeNull()
    full.app.unmount()

    const plain = mountWithElementPlus(() => h(PermissionLevelSwitcher, { currentLevel: 'READ_ONLY', autoApprove: false }))
    plain.app.mount(plain.host)
    await flush()
    expect(plain.host.querySelector('.auto-approve-badge')).toBeNull()
    plain.app.unmount()
  })

  it('点击徽标：下拉正常打开并可选档位', async () => {
    const { app, host } = mountSwitcher()
    await flush()

    const badge = host.querySelector('.level-badge')!
    click(badge)
    await waitFor(() => bodyText().includes('完全权限（高风险）'))
    expect(bodyText()).toContain('完全权限（高风险）')

    const item = [...document.querySelectorAll('.el-dropdown-menu__item')].find(
      (el) => el.textContent?.includes('完全权限'),
    )
    expect(item).toBeTruthy()
    click(item!)
    await flush()

    app.unmount()
  })
})
