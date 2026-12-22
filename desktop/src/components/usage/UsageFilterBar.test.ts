// Node 环境无 DOM，用 compiler-dom 补客户端 render + 无 DOM 渲染器点按钮。
// 覆盖（设置页与抽屉明细 Tab 共用的筛选栏）：模型选项来自 /models/active；
// 选中模型后合并出新 filters（modelId）并触发查询；重置回落空筛选。
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import * as Vue from 'vue'
import { h, nextTick, ref, defineComponent, createRenderer } from 'vue'
import { parse, compileScript } from '@vue/compiler-sfc'
import { compile } from '@vue/compiler-dom'

vi.mock('vue', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    useSSRContext: () => ({ modules: new Set(), scopeId: null, styles: '' }),
  }
})

const apiCalls: string[] = []
vi.mock('../../api', () => ({
  api: {
    get: async (url: string) => {
      apiCalls.push(url)
      return {
        data: [
          { id: 3, name: 'GPT-4', modelId: 'gpt-4' },
          { id: 5, name: 'Claude', modelId: 'claude-sonnet' },
        ],
      }
    },
  },
}))

// 组件只从 element-plus 导入 ElMessage：warning 要能被断言（同 InboxDrawer.test.ts 套路）。
const warnings: string[] = []
vi.mock('element-plus', () => ({
  ElMessage: {
    warning: (message: string) => { warnings.push(message) },
  },
}))

import UsageFilterBar from './UsageFilterBar.vue'
import { EMPTY_USAGE_FILTERS, type UsageFilters } from './types'

const descriptor = parse(readFileSync(new URL('./UsageFilterBar.vue', import.meta.url), 'utf8')).descriptor
const script = compileScript(descriptor, { id: 'usage-filter-bar' })
const compiled = compile(descriptor.template!.content, {
  mode: 'function',
  prefixIdentifiers: true,
  bindingMetadata: script.bindings,
})
const clientRender = new Function('Vue', compiled.code)(Vue) as (ctx: unknown, cache: unknown) => unknown

const ElForm = defineComponent({ render() { return h('form', this.$slots.default?.() ?? []) } })
const ElFormItem = defineComponent({ render() { return h('div', this.$slots.default?.() ?? []) } })
/** v-for 选项被包在 Fragment 里（type 为 symbol），注释 vnode 同类；递归展平后只留带 props 的选项。 */
function collectOptionVnodes(nodes: unknown[]): Array<{ props: Record<string, unknown> }> {
  const out: Array<{ props: Record<string, unknown> }> = []
  for (const n of nodes) {
    const v = n as { type?: unknown; props?: Record<string, unknown> | null; children?: unknown } | null | undefined
    if (v == null) continue
    if (typeof v.type === 'symbol') {
      if (Array.isArray(v.children)) out.push(...collectOptionVnodes(v.children))
      continue
    }
    if (v.props != null) out.push({ props: v.props })
  }
  return out
}

const ElSelect = defineComponent({
  props: { modelValue: { type: [String, Number, Boolean], default: undefined } },
  render() {
    const options = collectOptionVnodes(this.$slots.default?.() ?? [])
    const attrs = this.$attrs as Record<string, unknown>
    return h('div', { class: 'el-select-stub' }, options.map((opt, i) =>
      h('button', {
        key: i,
        class: 'el-option-stub',
        'data-label': String(opt.props.label),
        onClick: () => {
          const handler = attrs['onUpdate:modelValue']
          if (typeof handler === 'function') (handler as (v: unknown) => void)(opt.props.value)
        },
      }, String(opt.props.label)),
    ))
  },
})
const ElOption = { props: ['value', 'label'], render() { return h('option') } }
/**
 * el-input 替身：无 DOM 环境没有真实输入框，测试通过 handle 驱动文本与事件回放
 * （`setValue` = 输入 / v-model 更新，`fire('change')` = 失焦或回车提交，
 * `fire('clear')` = 点可清除图标，`fire('enter')` = @keyup.enter）。
 */
interface InputHandle {
  setValue: (value: string) => void
  fire: (event: 'change' | 'clear' | 'enter') => void
  value: () => string
}
const inputHandles: InputHandle[] = []
const ElInput = defineComponent({
  name: 'ElInputStub',
  props: { modelValue: { type: String, default: '' } },
  emits: ['update:modelValue', 'change', 'clear', 'keyup'],
  setup(props, { emit }) {
    inputHandles.push({
      setValue: (value) => emit('update:modelValue', value),
      fire: (event) => {
        if (event === 'change') emit('change', props.modelValue)
        else if (event === 'clear') emit('clear')
        // @keyup.enter 在模板里带 withKeys 包装，必须给带 key 的事件对象才放行
        else emit('keyup', { key: 'Enter' })
      },
      value: () => String(props.modelValue ?? ''),
    })
    return () => h('div', { class: 'el-input-stub', 'data-value': String(props.modelValue ?? '') })
  },
})
const ElButton = defineComponent({
  props: { type: String, size: String, text: Boolean },
  render() {
    const attrs = this.$attrs as Record<string, unknown>
    return h('button', {
      class: 'el-button-stub',
      onClick: () => {
        if (typeof attrs.onClick === 'function') (attrs.onClick as () => void)()
      },
    }, this.$slots.default?.() ?? [])
  },
})

interface StubEl { tag: string; children: StubNode[]; parent: StubEl | null; props: Record<string, unknown> }
type StubNode = StubEl | { text: string; parent: StubEl | null }

function nodeOps() {
  const handlers = new Map<StubEl, Array<(e?: unknown) => unknown>>()
  const mousedownHandlers = new Map<StubEl, Array<(e?: unknown) => unknown>>()
  const createElement = (tag: string): StubEl => ({ tag, children: [], parent: null, props: {} })
  const createText = (text: string): StubNode => ({ text, parent: null })
  return {
    handlers,
    mousedownHandlers,
    ops: {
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
      nextSibling: (n: StubNode) => {
        const p = n.parent
        if (!p) return null
        return p.children[p.children.indexOf(n) + 1] ?? null
      },
      querySelector: () => null,
      setScopeId: () => {},
      cloneNode: (el: StubEl) => el,
      insertStaticContent: () => [createElement('static-start'), createElement('static-end')] as [StubEl, StubEl],
      patchProp: (el: StubEl, key: string, _prev: unknown, next: unknown) => {
        el.props[key] = next
        // 按钮上同时挂了 @mousedown.prevent 与 @click：两类事件分开收集，
        // 否则点击辅助函数会取到 mousedown 包装（它的 preventDefault 需要真实事件对象）。
        const target = key === 'onMousedown' ? mousedownHandlers : key === 'onClick' ? handlers : null
        if (!target) return
        // attrs 回退与显式 prop 同名时 Vue 会把 onClick 合并成函数数组，两种形态都要收
        const fns = Array.isArray(next) ? next : [next]
        for (const fn of fns) {
          if (typeof fn === 'function') {
            const arr = target.get(el) ?? []
            arr.push(fn as (e?: unknown) => unknown)
            target.set(el, arr)
          }
        }
      },
    },
  }
}

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i++) { await Promise.resolve(); await nextTick() }
}

function subtreeText(el: StubEl): string {
  const acc: string[] = []
  const walk = (n: StubNode) => {
    if ('text' in n) { acc.push(n.text); return }
    for (const c of n.children) walk(c)
  }
  for (const c of el.children) walk(c)
  return acc.join('')
}

const FilterBarPanel = {
  ...(UsageFilterBar as object),
  components: { 'el-form': ElForm, ElForm, 'el-form-item': ElFormItem, ElFormItem, 'el-select': ElSelect, ElSelect, 'el-option': ElOption, ElOption, 'el-button': ElButton, ElButton, 'el-input': ElInput, ElInput },
  render: clientRender,
}

interface Emission {
  type: 'update' | 'search'
  value?: UsageFilters
}

function mount(initial: Partial<UsageFilters> = {}) {
  const emissions: Emission[] = []
  const filters = ref<UsageFilters>({ ...EMPTY_USAGE_FILTERS, ...initial })
  const syncKey = ref(0)
  inputHandles.length = 0
  const Host = defineComponent({
    render: () => h(FilterBarPanel as never, {
      modelValue: filters.value,
      sessionSyncKey: syncKey.value,
      'onUpdate:modelValue': (v: UsageFilters) => { emissions.push({ type: 'update', value: v }); filters.value = v },
      onSearch: () => { emissions.push({ type: 'search' }) },
    } as never),
  })
  const { ops, handlers, mousedownHandlers } = nodeOps()
  const { createApp } = createRenderer(ops as never)
  const root = ops.createElement('root')
  const app = createApp(Host)
  const errors: unknown[] = []
  app.config.warnHandler = () => {}
  app.config.errorHandler = (err) => { errors.push(err) }
  app.mount(root as never)
  if (errors.length) throw errors[0]

  const findAll = (pred: (el: StubEl) => boolean): StubEl[] => {
    const out: StubEl[] = []
    const walk = (el: StubEl) => {
      if (pred(el)) out.push(el)
      for (const c of el.children) if (!('text' in c)) walk(c)
    }
    for (const c of root.children) if (!('text' in c)) walk(c)
    return out
  }
  const clickButton = (pred: (el: StubEl) => boolean, label: string) => {
    const hit = findAll(el => el.tag === 'button' && pred(el))[0]
    if (!hit) {
      const buttons = findAll(el => el.tag === 'button').map(el => subtreeText(el)).join(' | ')
      throw new Error(`button not found: ${label}; buttons=${buttons || '(none)'}`)
    }
    const arr = handlers.get(hit)
    if (!arr || !arr.length) throw new Error(`no click handler on: ${label}`)
    return arr[arr.length - 1]!()
  }
  /** 触发按钮的 mousedown，返回是否调用了 preventDefault（= 阻止输入框失焦）。 */
  const mousedownOn = (label: string): boolean => {
    const hit = findAll(el => el.tag === 'button' && subtreeText(el).includes(label))[0]
    if (!hit) throw new Error(`button not found: ${label}`)
    const arr = mousedownHandlers.get(hit)
    if (!arr || !arr.length) return false
    let prevented = false
    for (const fn of arr) fn({ preventDefault: () => { prevented = true } })
    return prevented
  }
  return {
    emissions,
    filters,
    type: (value: string) => inputHandles[0]!.setValue(value),
    fire: (event: 'change' | 'clear' | 'enter') => inputHandles[0]!.fire(event),
    inputValue: () => inputHandles[0]!.value(),
    bumpSyncKey: () => { syncKey.value += 1 },
    optionTexts: () => findAll(el => String(el.props.class ?? '').includes('el-option-stub')).map(el => subtreeText(el)),
    clickOption: (label: string) => clickButton(el => subtreeText(el) === label, `option ${label}`),
    clickQuery: () => clickButton(el => subtreeText(el).includes('查询'), '查询'),
    clickReset: () => clickButton(el => subtreeText(el).includes('重置'), '重置'),
    mousedownQuery: () => mousedownOn('查询'),
    mousedownReset: () => mousedownOn('重置'),
  }
}

beforeEach(() => {
  apiCalls.length = 0
  warnings.length = 0
})

describe('UsageFilterBar 模型筛选', () => {
  it('挂载即拉 /models/active，模型下拉渲染模型名选项', async () => {
    const m = mount()
    await flush()
    expect(apiCalls).toContain('/models/active')
    expect(m.optionTexts()).toContain('GPT-4')
    expect(m.optionTexts()).toContain('Claude')
  })

  it('选中模型 → 合并出 modelId 并触发查询', async () => {
    const m = mount()
    await flush()
    m.clickOption('GPT-4')
    await flush()
    expect(m.emissions).toEqual([
      { type: 'update', value: { scene: '', modelId: 3, success: undefined } },
      { type: 'search' },
    ])
  })

  it('选中「取消」→ 合并出 cancelled=true 并清空成败（取消单列一档，不是失败）', async () => {
    const m = mount()
    await flush()
    m.clickOption('取消')
    await flush()
    expect(m.emissions).toEqual([
      { type: 'update', value: { scene: '', modelId: undefined, success: undefined, cancelled: true } },
      { type: 'search' },
    ])
  })

  it('选中「失败」→ 纯失败（cancelled 清空，不再混入用户取消）', async () => {
    const m = mount()
    await flush()
    m.clickOption('失败')
    await flush()
    expect(m.emissions).toEqual([
      { type: 'update', value: { scene: '', modelId: undefined, success: false, cancelled: undefined } },
      { type: 'search' },
    ])
  })

  it('重置 → 回落空筛选并触发查询', async () => {
    const m = mount()
    await flush()
    m.clickOption('Claude')
    await flush()
    m.clickReset()
    await flush()
    const last = m.emissions[m.emissions.length - 2]
    expect(last).toEqual({ type: 'update', value: { ...EMPTY_USAGE_FILTERS } })
    expect(m.emissions[m.emissions.length - 1]).toEqual({ type: 'search' })
  })
})

describe('UsageFilterBar 会话筛选', () => {
  it('挂载时父组件已带 sessionId（深链首挂载）→ 输入框首屏即回显', async () => {
    const m = mount({ sessionId: 42 })
    await flush()
    expect(m.inputValue()).toBe('42')
  })

  it('输入合法会话 ID 后失焦 → 合并出 sessionId 并触发一次查询', async () => {
    const m = mount()
    await flush()
    m.type('123')
    m.fire('change')
    await flush()
    expect(m.emissions).toEqual([
      { type: 'update', value: { ...EMPTY_USAGE_FILTERS, sessionId: 123 } },
      { type: 'search' },
    ])
    expect(m.filters.value.sessionId).toBe(123)
  })

  it('@change 与 @keyup.enter 同时到达时不重复查询', async () => {
    const m = mount()
    await flush()
    m.type('123')
    m.fire('change')
    await flush()
    m.fire('enter')
    await flush()
    // 只有第一次提交落地：一次 update + 一次 search
    expect(m.emissions.map((e) => e.type)).toEqual(['update', 'search'])
  })

  it('非法输入 → 提示、不发查询，输入框回显当前已生效值', async () => {
    const m = mount()
    await flush()
    m.type('abc')
    m.fire('change')
    await flush()
    expect(warnings).toEqual(['请输入正整数会话 ID'])
    expect(m.emissions).toEqual([])
    expect(m.inputValue()).toBe('')
  })

  it('非法输入时已有生效筛选 → 回显生效值而不是用户刚敲的内容', async () => {
    const m = mount({ sessionId: 7 })
    await flush()
    m.type('1.5')
    m.fire('change')
    await flush()
    expect(warnings).toHaveLength(1)
    expect(m.emissions).toEqual([])
    expect(m.inputValue()).toBe('7')
  })

  it('纯空格 → 按清空处理（不提示、不发多余查询）', async () => {
    const m = mount({ sessionId: 42 })
    await flush()
    m.type('   ')
    m.fire('change')
    await flush()
    expect(warnings).toEqual([])
    expect(m.emissions).toEqual([
      { type: 'update', value: { ...EMPTY_USAGE_FILTERS } },
      { type: 'search' },
    ])
    expect(m.inputValue()).toBe('')
  })

  it('全角数字与前导零归一化后生效，回显半角无前导零', async () => {
    const m = mount()
    await flush()
    m.type('０４２')
    m.fire('change')
    await flush()
    expect(m.filters.value.sessionId).toBe(42)
    expect(m.inputValue()).toBe('42')

    m.type('000042')
    m.fire('change')
    await flush()
    // 与已生效值相同：不重复查询
    expect(m.emissions.map((e) => e.type)).toEqual(['update', 'search'])
    expect(m.inputValue()).toBe('42')
  })

  it('点清除图标 → 清空会话筛选并查询', async () => {
    const m = mount({ sessionId: 42 })
    await flush()
    m.fire('clear')
    await flush()
    expect(m.emissions).toEqual([
      { type: 'update', value: { ...EMPTY_USAGE_FILTERS } },
      { type: 'search' },
    ])
    expect(m.inputValue()).toBe('')
  })

  it('原本没有会话筛选时点清除 → 不产生任何请求', async () => {
    const m = mount()
    await flush()
    m.fire('clear')
    await flush()
    expect(m.emissions).toEqual([])
  })

  it('点「查询」带未提交的合法值 → 先 update 再只发一次查询', async () => {
    const m = mount()
    await flush()
    m.type('9')
    m.clickQuery()
    await flush()
    expect(m.emissions.map((e) => e.type)).toEqual(['update', 'search'])
    expect(m.emissions[0]!.value!.sessionId).toBe(9)
  })

  it('点「查询」带非法值 → 提示后按当前已生效筛选查询', async () => {
    const m = mount({ sessionId: 3 })
    await flush()
    m.type('-1')
    m.clickQuery()
    await flush()
    expect(warnings).toEqual(['请输入正整数会话 ID'])
    expect(m.emissions.map((e) => e.type)).toEqual(['search'])
    expect(m.inputValue()).toBe('3')
  })

  it('点「重置」→ 会话与其他筛选一起清空，输入框清空', async () => {
    const m = mount({ sessionId: 42, scene: 'chat' })
    await flush()
    m.clickReset()
    await flush()
    expect(m.emissions).toEqual([
      { type: 'update', value: { ...EMPTY_USAGE_FILTERS } },
      { type: 'search' },
    ])
    expect(m.inputValue()).toBe('')
  })

  it('输入非法值后点「重置」→ 直接清空，不弹告警、只发一次查询（按钮阻止失焦）', async () => {
    const m = mount({ sessionId: 42 })
    await flush()
    m.type('abc')
    m.clickReset()
    await flush()
    expect(warnings).toEqual([])
    expect(m.emissions.map((e) => e.type)).toEqual(['update', 'search'])
    expect(m.inputValue()).toBe('')
  })

  it('查询 / 重置按钮阻止 mousedown 默认行为（否则失焦会先提交一次，导致双发）', async () => {
    const m = mount({ sessionId: 42 })
    await flush()
    m.type('9')
    expect(m.mousedownQuery()).toBe(true)
    expect(m.mousedownReset()).toBe(true)
    // 阻止失焦后，点击只由按钮自己提交：一次 update + 一次 search
    m.clickQuery()
    await flush()
    expect(m.emissions.map((e) => e.type)).toEqual(['update', 'search'])
  })

  it('父组件原地合并（同一 reactive 对象改属性）→ 输入框也随之回显', async () => {
    const m = mount()
    await flush()
    // 生产路径就是原地合并（UsageDetailTab.applyFilters），不是整体换对象
    Object.assign(m.filters.value, { sessionId: 88 })
    await flush()
    expect(m.inputValue()).toBe('88')
  })

  it('sessionSyncKey 变化 → 把未提交的输入拉回当前生效值（同会话重复深链）', async () => {
    const m = mount({ sessionId: 42 })
    await flush()
    m.type('999')
    await flush()
    expect(m.inputValue()).toBe('999')

    m.bumpSyncKey()
    await flush()
    expect(m.inputValue()).toBe('42')
    // 只同步文本，不产生查询
    expect(m.emissions).toEqual([])
  })

  it('父组件从外部改 sessionId（深链覆盖 / 清筛选）→ 输入框同步回显', async () => {
    const m = mount()
    await flush()
    expect(m.inputValue()).toBe('')

    m.filters.value = { ...EMPTY_USAGE_FILTERS, sessionId: 77 }
    await flush()
    expect(m.inputValue()).toBe('77')

    m.filters.value = { ...EMPTY_USAGE_FILTERS }
    await flush()
    expect(m.inputValue()).toBe('')
  })
})
