// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest'
import { createApp, defineComponent, h, type App } from 'vue'
import LocalWorkspacePickButton from './LocalWorkspacePickButton.vue'

/**
 * 「选择其他目录」动作钮回归（2026-12-06）：居中态面板与 docked 配置条共用同一组件，
 * 守住三件事——文案固定、触屏放大态、点击上抛（桌面端据此弹原生目录对话框）。
 * 样式本身不进断言（scoped CSS 不参与 jsdom 计算），改的是「复用 .pp-action 被压扁」
 * 那一类结构问题：这里断言类名携带自有样式，不再挂列表动作钮的 pp-action。
 */
describe('LocalWorkspacePickButton', () => {
  let host: HTMLDivElement
  let app: App

  function mount(props: Record<string, unknown> = {}): { picks: number } {
    const state = { picks: 0 }
    const Host = defineComponent({
      setup() {
        return () => h(LocalWorkspacePickButton as never, {
          ...props,
          onPick: () => { state.picks++ },
        })
      },
    })
    app = createApp(Host)
    app.mount(host)
    return state
  }

  afterEach(() => {
    app.unmount()
    host.remove()
  })

  it('渲染固定文案，且不透用列表动作钮的 pp-action 类', () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    mount()
    const btn = host.querySelector('button')!
    expect(btn.textContent?.trim()).toBe('选择其他目录')
    expect(btn.classList.contains('ws-local-pick')).toBe(true)
    expect(btn.classList.contains('pp-action')).toBe(false)
    expect(btn.classList.contains('is-mobile')).toBe(false)
  })

  it('isMobile 时带触屏放大类', () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    mount({ isMobile: true })
    expect(host.querySelector('button')!.classList.contains('is-mobile')).toBe(true)
  })

  it('点击上抛 pick（上层据此调用原生目录对话框）', () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    const state = mount()
    host.querySelector('button')!.click()
    expect(state.picks).toBe(1)
  })
})
