// Node 环境无 DOM，用 compiler-dom 补客户端 render + 无 DOM 渲染器。
// 覆盖抽屉层的中转契约：openRequest 决定 activeTab；带 sessionId 时另派 sessionRequest 给
// 明细 Tab（nonce 随 openRequest 透传）；不带 sessionId 的跳转（预算提醒）不改会话筛选。
import { describe, expect, it, vi, beforeEach } from 'vitest'
import * as Vue from 'vue'
import { h, nextTick, ref, defineComponent, createRenderer } from 'vue'

const stubs = vi.hoisted(() => ({
  detailProps: [] as Array<{ refreshKey?: number; sessionRequest?: { sessionId: number; nonce: number } | null }>,
  activeTabs: [] as string[],
}))

vi.mock('vue', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    useSSRContext: () => ({ modules: new Set(), scopeId: null, styles: '' }),
  }
})

// 抽屉打开且停在总览时会拉 summary：这里只需要不抛错。
vi.mock('../../api', () => ({
  fetchMyUsageSummary: async () => ({ totals: null, byModel: [], byScene: [], byAgent: [] }),
}))

vi.mock('./PeriodPicker.vue', () => ({
  default: defineComponent({
    name: 'PeriodPickerStub',
    props: { modelValue: String, customRange: Object },
    emits: ['select', 'custom'],
    render() { return h('div', { class: 'period-picker-stub' }) },
  }),
}))

// 模块级 mock 的工厂在文件顶部提升执行：这里只用字面量定义组件（不引用外部 const），
// 需要记录 props 的两个替身通过 vi.hoisted 的 stubs 回传。
vi.mock('./UsageOverviewTab.vue', () => ({
  default: { name: 'UsageOverviewTabStub', props: ['summary', 'loading'], render: () => null },
}))
vi.mock('./UsageTrendTab.vue', () => ({
  default: { name: 'UsageTrendTabStub', props: ['range', 'dateRange', 'refreshKey'], render: () => null },
}))
vi.mock('./UsageBudgetTab.vue', () => ({
  default: { name: 'UsageBudgetTabStub', props: ['refreshKey'], render: () => null },
}))
vi.mock('./UsageDetailTab.vue', () => ({
  default: {
    name: 'UsageDetailTabStub',
    props: { refreshKey: Number, sessionRequest: { type: Object, default: null } },
    emits: ['close'],
    render(this: { refreshKey?: number; sessionRequest?: unknown }) {
      stubs.detailProps.push({ refreshKey: this.refreshKey, sessionRequest: this.sessionRequest as never })
      return null
    },
  },
}))

import UsageDrawer from './UsageDrawer.vue'
import { parse, compileScript } from '@vue/compiler-sfc'
import { compile } from '@vue/compiler-dom'
import { readFileSync } from 'node:fs'

const descriptor = parse(readFileSync(new URL('./UsageDrawer.vue', import.meta.url), 'utf8')).descriptor
const compiledScript = compileScript(descriptor, { id: 'usage-drawer' })
const compiledTemplate = compile(descriptor.template!.content, {
  mode: 'function',
  prefixIdentifiers: true,
  bindingMetadata: compiledScript.bindings,
})
const clientRender = new Function('Vue', compiledTemplate.code)(Vue) as (ctx: unknown, cache: unknown) => unknown
const DrawerComponent = {
  ...(UsageDrawer as object),
  render: clientRender,
}

const DrawerStub = defineComponent({
  name: 'ElDrawerStub',
  props: { modelValue: Boolean, withHeader: Boolean, size: String, appendToBody: Boolean },
  render() {
    return h('div', { class: 'el-drawer-stub' }, [
      h('div', { class: 'el-drawer-header-stub' }, (this.$slots.header?.() ?? []) as never),
      h('div', { class: 'el-drawer-body-stub' }, (this.$slots.default?.() ?? []) as never),
    ])
  },
})
/** el-tabs 替身：记录当前激活 Tab 并渲染全部 pane（等价于 EP 非 lazy 行为）。 */
const TabsStub = defineComponent({
  name: 'ElTabsStub',
  props: { modelValue: String },
  emits: ['update:modelValue'],
  render() {
    stubs.activeTabs.push(String(this.modelValue))
    return h('div', { class: 'el-tabs-stub' }, (this.$slots.default?.() ?? []) as never)
  },
})
const TabPaneStub = defineComponent({
  name: 'ElTabPaneStub',
  props: { label: String, name: String },
  render() {
    return h('div', { class: 'el-tab-pane-stub', 'data-name': this.name }, (this.$slots.default?.() ?? []) as never)
  },
})
const ButtonStub = defineComponent({
  name: 'ElButtonStub',
  props: { text: Boolean, icon: Object, loading: Boolean },
  render() { return h('button', {}, (this.$slots.default?.() ?? []) as never) },
})
const TooltipStub = defineComponent({
  name: 'ElTooltipStub',
  props: { content: String, placement: String, showAfter: Number },
  render() { return h('div', {}, (this.$slots.default?.() ?? []) as never) },
})

interface StubEl { tag: string; children: StubNode[]; parent: StubEl | null; props: Record<string, unknown> }
type StubNode = StubEl | { text: string; parent: StubEl | null }

function nodeOps() {
  const createElement = (tag: string): StubEl => ({ tag, children: [], parent: null, props: {} })
  const createText = (text: string): StubNode => ({ text, parent: null })
  return {
    createElement,
    createText,
    createComment: (t: string) => createText(t),
    setText: (n: StubNode, t: string) => { if ('text' in n) n.text = String(t) },
    setElementText: (el: StubEl, t: string) => { el.children = [{ text: String(t), parent: el }] },
    insert: (child: StubNode, parent: StubEl) => { child.parent = parent; parent.children.push(child) },
    remove: (child: StubNode) => {
      const p = child.parent
      if (p && !('text' in p)) {
        const i = p.children.indexOf(child)
        if (i >= 0) p.children.splice(i, 1)
      }
      child.parent = null
    },
    parentNode: (n: StubNode) => n.parent ?? null,
    nextSibling: () => null,
    querySelector: () => null,
    setScopeId: () => {},
    cloneNode: (el: StubEl) => el,
    insertStaticContent: () => [createElement('static-start'), createElement('static-end')] as [StubEl, StubEl],
    patchProp: () => {},
  }
}

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i++) { await Promise.resolve(); await nextTick() }
}

type OpenRequest = { tab: 'overview' | 'trend' | 'detail' | 'budget'; nonce: number; sessionId?: number } | null

function mount(initial: OpenRequest = null) {
  const openRequest = ref<OpenRequest>(initial)
  stubs.detailProps.length = 0
  stubs.activeTabs.length = 0
  const Host = defineComponent({
    render: () => h(DrawerComponent as never, {
      modelValue: true,
      openRequest: openRequest.value,
      'onUpdate:modelValue': () => {},
    } as never),
  })
  const { createApp } = createRenderer(nodeOps() as never)
  const app = createApp(Host)
  app.component('el-drawer', DrawerStub)
  app.component('el-tabs', TabsStub)
  app.component('el-tab-pane', TabPaneStub)
  app.component('el-button', ButtonStub)
  app.component('el-tooltip', TooltipStub)
  const errors: unknown[] = []
  app.config.warnHandler = () => {}
  app.config.errorHandler = (err) => { errors.push(err) }
  app.mount({ tag: 'root', children: [], parent: null, props: {} } as never)
  if (errors.length) throw errors[0]
  return { openRequest }
}

beforeEach(() => {
  stubs.detailProps.length = 0
  stubs.activeTabs.length = 0
})

describe('UsageDrawer openRequest 透传', () => {
  // 生产时序：抽屉先随顶栏挂载（openRequest 为空），事件到达时 watch 才生效。
  // 因此用例都从 null 起再改 openRequest，而不是挂着预设值挂载。
  it('带 sessionId 的 openRequest → 切明细 Tab 并把 { sessionId, nonce } 交给明细', async () => {
    const m = mount()
    await flush()
    m.openRequest.value = { tab: 'detail', sessionId: 9, nonce: 1 }
    await flush()
    expect(stubs.activeTabs[stubs.activeTabs.length - 1]).toBe('detail')
    expect(stubs.detailProps[stubs.detailProps.length - 1]!.sessionRequest)
      .toEqual({ sessionId: 9, nonce: 1 })
  })

  it('不带 sessionId 的跳转（预算提醒）→ 切 Tab，但不动已生效的会话请求', async () => {
    const m = mount()
    await flush()
    m.openRequest.value = { tab: 'detail', sessionId: 9, nonce: 1 }
    await flush()
    m.openRequest.value = { tab: 'budget', nonce: 2 }
    await flush()
    expect(stubs.activeTabs[stubs.activeTabs.length - 1]).toBe('budget')
    // sessionRequest 仍是上一次的对象，不被预算跳转清掉
    expect(stubs.detailProps[stubs.detailProps.length - 1]!.sessionRequest)
      .toEqual({ sessionId: 9, nonce: 1 })
  })

  it('同一会话的新 nonce → 透传新对象（明细侧 watch 才会再次触发）', async () => {
    const m = mount()
    await flush()
    m.openRequest.value = { tab: 'detail', sessionId: 9, nonce: 1 }
    await flush()
    const first = stubs.detailProps[stubs.detailProps.length - 1]!.sessionRequest
    m.openRequest.value = { tab: 'detail', sessionId: 9, nonce: 2 }
    await flush()
    const second = stubs.detailProps[stubs.detailProps.length - 1]!.sessionRequest
    expect(second).toEqual({ sessionId: 9, nonce: 2 })
    expect(second).not.toBe(first)
    expect(first).toEqual({ sessionId: 9, nonce: 1 })
  })
})
