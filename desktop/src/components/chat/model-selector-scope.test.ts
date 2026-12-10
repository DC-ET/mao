// @vitest-environment jsdom
/**
 * 客户端模型选择器只列客户端可选模型，并把「当前模型不在列表」渲染为只读的
 * 「仅管理端」项（技术方案 2026-11-24 §8.1）。
 *
 * 原先用 readFileSync 断言源码文本，改不出行为也能通过；这里挂真实组件，
 * 只 mock 掉 api，断言请求参数、只读项的出现条件与「不可点击选择」。
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import ElementPlus from 'element-plus'

const get = vi.fn()
vi.mock('../../api', () => ({ api: { get: (...args: unknown[]) => get(...args) } }))

import ModelSelector from './ModelSelector.vue'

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
  get.mockReset()
})

async function mountSelector(
  modelId: number | undefined,
  onSelect?: (id: number, modelIdStr: string) => void,
): Promise<{ host: HTMLElement; unmount: () => void }> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({ render: () => h(ModelSelector, { modelId, onSelect }) })
  app.use(ElementPlus)
  app.mount(host)
  await nextTick()
  await nextTick()
  return { host, unmount: () => app.unmount() }
}

/** 打开弹层：el-popover 的 reference 是按钮，click 触发 before-enter → loadModels。 */
async function openPopover(host: HTMLElement): Promise<void> {
  const trigger = host.querySelector('button.model-name') as HTMLButtonElement
  trigger.click()
  await nextTick()
  await new Promise((r) => setTimeout(r, 0))
  await nextTick()
}

function listbox(): HTMLElement | null {
  return document.body.querySelector('.model-selector')
}

const candidates = {
  data: [{ id: 2, name: 'gpt-4o', modelId: 'gpt-4o', supportsVision: false, isDefault: false }],
}

describe('ModelSelector 客户端可选', () => {
  it('拉取候选时带 scope=client', async () => {
    get.mockResolvedValue({ data: [] })
    const { host, unmount } = await mountSelector(1)
    await openPopover(host)
    expect(get).toHaveBeenCalledWith('/models/active', { params: { scope: 'client' } })
    unmount()
  })

  it('成功加载且当前模型不在候选列表时，渲染只读的「仅管理端」项', async () => {
    get.mockImplementation(async (url: string) =>
      url === '/models/active' ? candidates : { data: { name: '隐藏模型' } },
    )
    const { host, unmount } = await mountSelector(99)
    await openPopover(host)
    expect(listbox()).not.toBeNull()
    expect(listbox()!.textContent).toContain('仅管理端')
    unmount()
  })

  it('当前模型在候选列表内时不出现「仅管理端」', async () => {
    get.mockImplementation(async (url: string) =>
      url === '/models/active' ? candidates : { data: { name: 'gpt-4o' } },
    )
    const { host, unmount } = await mountSelector(2)
    await openPopover(host)
    expect(listbox()!.textContent).not.toContain('仅管理端')
    unmount()
  })

  it('列表请求失败时不得凭空列表推断「仅管理端」', async () => {
    get.mockImplementation(async (url: string) => {
      if (url === '/models/active') throw new Error('boom')
      return { data: { name: '某模型' } }
    })
    const { host, unmount } = await mountSelector(99)
    await openPopover(host)
    expect(listbox()!.textContent).not.toContain('仅管理端')
    unmount()
  })

  it('只读项点击不派发选择事件', async () => {
    const selected = vi.fn()
    get.mockImplementation(async (url: string) =>
      url === '/models/active' ? candidates : { data: { name: '隐藏模型' } },
    )
    const { host, unmount } = await mountSelector(99, selected)
    await openPopover(host)

    const readonly = listbox()!.querySelector('.model-option.current.readonly') as HTMLElement
    expect(readonly).not.toBeNull()
    readonly.click()
    await nextTick()
    expect(selected).not.toHaveBeenCalled()
    unmount()
  })
})
