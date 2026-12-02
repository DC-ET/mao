import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import * as Vue from 'vue'
import { createRenderer, defineComponent, h, nextTick, ref } from 'vue'
import { compile } from '@vue/compiler-dom'
import { compileScript, parse } from '@vue/compiler-sfc'
import type { SubagentItem } from '../../stores/session'

vi.mock('vue', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    useSSRContext: () => ({ modules: new Set(), scopeId: null, styles: '' }),
  }
})

import SubagentList from './SubagentList.vue'

const descriptor = parse(readFileSync(new URL('./SubagentList.vue', import.meta.url), 'utf8')).descriptor
const script = compileScript(descriptor, { id: 'subagent-list-test' })
const compiled = compile(descriptor.template!.content, {
  mode: 'function',
  prefixIdentifiers: true,
  bindingMetadata: script.bindings,
})
const clientRender = new Function('Vue', compiled.code)(Vue) as (ctx: unknown, cache: unknown) => unknown
const ClientSubagentList = { ...(SubagentList as object), render: clientRender }

interface StubEl {
  tag: string
  children: StubNode[]
  parent: StubEl | null
  props: Record<string, unknown>
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}
type StubNode = StubEl | { text: string; parent: StubEl | null }

function makeRenderer() {
  const createElement = (tag: string): StubEl => ({
    tag,
    children: [],
    parent: null,
    props: {},
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
  })
  const createText = (text: string): StubNode => ({ text, parent: null })
  return createRenderer<StubNode, StubEl>({
    createElement,
    createText,
    createComment: (t: string) => createText(t),
    setText: (n, t) => { if ('text' in n) n.text = String(t) },
    setElementText: (el, t) => { el.children = [{ text: String(t), parent: el }] },
    insert: (child, parent, anchor) => {
      child.parent = parent
      const idx = anchor ? parent.children.indexOf(anchor) : -1
      if (idx >= 0) parent.children.splice(idx, 0, child)
      else parent.children.push(child)
    },
    remove: (child) => {
      const p = child.parent
      if (p) {
        const idx = p.children.indexOf(child)
        if (idx >= 0) p.children.splice(idx, 1)
      }
      child.parent = null
    },
    parentNode: n => n.parent ?? null,
    nextSibling: (n) => {
      const p = n.parent
      if (!p) return null
      return p.children[p.children.indexOf(n) + 1] ?? null
    },
    querySelector: () => null,
    setScopeId: () => {},
    cloneNode: el => el,
    insertStaticContent: () => [createElement('s'), createElement('e')],
    patchProp: (el, key, _prev, next) => {
      el.props[key] = next
    },
  })
}

function walk(node: StubNode, visit: (el: StubEl) => void) {
  if ('tag' in node) {
    visit(node)
    for (const c of node.children) walk(c, visit)
  }
}

function findAllByClass(root: StubEl, cls: string): StubEl[] {
  const out: StubEl[] = []
  walk(root, (el) => {
    const c = String(el.props.class ?? '')
    if (c.split(/\s+/).includes(cls)) out.push(el)
  })
  return out
}

function textOf(node: StubNode): string {
  if ('text' in node) return node.text
  return node.children.map(textOf).join('')
}

function click(el: StubEl) {
  const fn = el.props.onClick
  if (typeof fn === 'function') (fn as () => void)()
}

function buildItems(): SubagentItem[] {
  return [
    { id: 1, title: '整理017/018', phase: 'COMPLETED', agentType: 'worker', createdAt: '2026-12-02T14:00:00Z' },
    { id: 2, title: '整理004/006', phase: 'COMPLETED', agentType: 'worker', createdAt: '2026-12-02T13:50:00Z' },
    { id: 3, title: '调研权限隔离', phase: 'COMPLETED', agentType: 'explorer', createdAt: '2026-12-02T10:00:00Z' },
    { id: 4, title: '调研流式机制', phase: 'COMPLETED', agentType: 'explorer', createdAt: '2026-12-02T09:50:00Z' },
    { id: 5, title: '评审归档交底书', phase: 'FAILED', agentType: 'reviewer', createdAt: '2026-12-02T09:00:00Z' },
    { id: 6, title: '生成最终报告', phase: 'RUNNING', agentType: 'worker', createdAt: '2026-12-02T14:30:00Z' },
    { id: 7, title: '调研会话可靠性', phase: 'COMPLETED', agentType: 'explorer', createdAt: '2026-12-02T08:00:00Z' },
  ]
}

describe('SubagentList.vue 方案 A 交互', () => {
  it('默认活跃置顶并折叠超过 5 条的历史，支持展开/收起与按角色筛选', async () => {
    const tasks = ref<SubagentItem[]>(buildItems())
    const activeId = ref<number | null>(6)
    const opened: Array<{ childSessionId: number; title: string }> = []

    const Host = defineComponent({
      setup() {
        return () => h(ClientSubagentList as never, {
          tasks: tasks.value,
          activeId: activeId.value,
          'onOpen-subagent': (payload: { childSessionId: number; title: string }) => opened.push(payload),
        })
      },
    })

    const container: StubEl = {
      tag: 'root', children: [], parent: null, props: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0,
    }
    makeRenderer().render(h(Host), container)
    await nextTick()

    // 首屏展示 5 条：RUNNING(6) 第一、FAILED(5) 第二、其余前 3 条完成项
    const rows = findAllByClass(container, 'subagent-item')
    expect(rows.length).toBe(5)
    expect(textOf(rows[0])).toContain('生成最终报告')
    expect(textOf(rows[1])).toContain('评审归档交底书')
    // activeId=6 高亮
    expect(String(rows[0].props.class)).toContain('active')
    expect(rows[0].props['aria-current']).toBe('true')

    // 底部折展按钮提示剩余 2 个
    const toggleBtn = findAllByClass(container, 'subagent-toggle-btn')[0]
    expect(toggleBtn).toBeDefined()
    expect(textOf(toggleBtn)).toContain('展开其余 2 个子代理')

    // 点开全部
    click(toggleBtn)
    await nextTick()
    expect(findAllByClass(container, 'subagent-item').length).toBe(7)
    expect(textOf(findAllByClass(container, 'subagent-toggle-btn')[0])).toContain('收起历史子代理')

    // 按角色筛选：点 explorer（共 3 条，不足 5 条不再显示折展按钮，且隐藏重复的 role 微标）
    const chips = findAllByClass(container, 'subagent-filter-chip')
    const explorerChip = chips.find(c => textOf(c).includes('explorer'))
    expect(explorerChip).toBeDefined()
    click(explorerChip!)
    await nextTick()

    const filteredRows = findAllByClass(container, 'subagent-item')
    expect(filteredRows.length).toBe(3)
    expect(findAllByClass(container, 'subagent-toggle-btn').length).toBe(0)
    expect(findAllByClass(container, 'subagent-type').length).toBe(0)

    // 点击条目发出 open-subagent 事件
    click(filteredRows[0])
    expect(opened).toEqual([{ childSessionId: 3, title: '调研权限隔离' }])
  })

  it('同会话新增子代理保留展开态，切主会话（无重叠 ID）自动复位筛选与展开态', async () => {
    const tasks = ref<SubagentItem[]>(buildItems())

    const Host = defineComponent({
      setup() {
        return () => h(ClientSubagentList as never, { tasks: tasks.value })
      },
    })

    const container: StubEl = {
      tag: 'root', children: [], parent: null, props: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0,
    }
    makeRenderer().render(h(Host), container)
    await nextTick()

    // 先展开
    click(findAllByClass(container, 'subagent-toggle-btn')[0])
    await nextTick()
    expect(findAllByClass(container, 'subagent-item').length).toBe(7)

    // 同会话追加新子代理：保留展开态
    tasks.value = [
      { id: 8, title: '新增子代理', phase: 'RUNNING', agentType: 'worker' },
      ...tasks.value,
    ]
    await nextTick()
    expect(findAllByClass(container, 'subagent-item').length).toBe(8)

    // 切换到另一个主会话（全新 ID 集，共 7 条）：自动复位为收起态（只露 5 条）
    tasks.value = Array.from({ length: 7 }, (_, i) => ({
      id: 100 + i,
      title: `新会话子代理 ${i}`,
      phase: 'COMPLETED' as const,
      agentType: i % 2 === 0 ? 'worker' : 'explorer',
    }))
    await nextTick()
    expect(findAllByClass(container, 'subagent-item').length).toBe(5)
    expect(textOf(findAllByClass(container, 'subagent-toggle-btn')[0])).toContain('展开其余 2 个子代理')
  })
})
