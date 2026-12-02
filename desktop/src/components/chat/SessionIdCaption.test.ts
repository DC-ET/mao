// 对话输入框外沿的会话号：小字居中，点击复制。无 id 不渲染（由调用方 v-if 保证，组件本身要求传入）。
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import * as Vue from 'vue'
import { defineComponent, h, createRenderer } from 'vue'
import { parse, compileScript } from '@vue/compiler-sfc'
import { compile } from '@vue/compiler-dom'

vi.mock('vue', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    useSSRContext: () => ({ modules: new Set(), scopeId: null, styles: '' }),
  }
})

vi.mock('element-plus', () => ({
  ElMessage: { error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() },
}))
vi.mock('../../utils/clipboard', () => ({ copyText: vi.fn(async () => true) }))

import SessionIdCaption from './SessionIdCaption.vue'
import { ElMessage } from 'element-plus'
import { copyText } from '../../utils/clipboard'

const descriptor = parse(readFileSync(new URL('./SessionIdCaption.vue', import.meta.url), 'utf8')).descriptor
const script = compileScript(descriptor, { id: 'session-id-caption' })
const compiled = compile(descriptor.template!.content, {
  mode: 'function',
  prefixIdentifiers: true,
  bindingMetadata: script.bindings,
})
const clientRender = new Function('Vue', compiled.code)(Vue) as (ctx: unknown, cache: unknown) => unknown
const ClientCaption = defineComponent({ ...(SessionIdCaption as object), render: clientRender } as never)

interface StubEl { tag: string; children: StubNode[]; parent: StubEl | null; props: Record<string, unknown> }
type StubNode = StubEl | { text: string; parent: StubEl | null }

const handlers = new WeakMap<StubEl, Array<(e?: unknown) => unknown>>()

function nodeOps() {
  const createElement = (tag: string): StubEl => ({ tag, children: [], parent: null, props: {} })
  const createText = (text: string): StubNode => ({ text, parent: null })
  return {
    createElement,
    createText,
    createComment: (t: string) => createText(t),
    setText: (n: StubNode, t: string) => { if ('text' in n) n.text = String(t) },
    setElementText: (el: StubEl, t: string) => { el.children = [{ text: String(t), parent: el }] },
    insert: (child: StubNode, parent: StubEl, anchor?: StubNode | null) => {
      child.parent = parent
      const idx = anchor ? parent.children.indexOf(anchor) : -1
      if (idx >= 0) parent.children.splice(idx, 0, child)
      else parent.children.push(child)
    },
    remove: (child: StubNode) => {
      const p = child.parent
      if (p) {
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
    insertStaticContent: (_content: string, _before: StubNode | null, _parent: StubEl): [StubEl, StubEl] => [
      createElement('static-start'),
      createElement('static-end'),
    ],
    patchProp: (el: StubEl, key: string, _prev: unknown, next: unknown) => {
      el.props[key] = next
      if (/^onClick/.test(key) && typeof next === 'function') {
        const arr = handlers.get(el) ?? []
        arr.push(next as (e?: unknown) => unknown)
        handlers.set(el, arr)
      }
    },
  }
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

function mountCaption(sessionId: string) {
  const Host = defineComponent({
    render: () => h(ClientCaption, { sessionId } as never),
  })
  const ops = nodeOps()
  const { createApp } = createRenderer(ops)
  const root = ops.createElement('root')
  const app = createApp(Host)
  const errors: unknown[] = []
  app.config.warnHandler = () => {}
  app.config.errorHandler = (err) => { errors.push(err) }
  app.mount(root as never)
  if (errors.length) throw errors[0]
  return { root }
}

function findButton(root: StubEl): StubEl {
  const walk = (el: StubEl): StubEl | null => {
    if (el.tag === 'button') return el
    for (const c of el.children) {
      if (!('text' in c)) {
        const hit = walk(c)
        if (hit) return hit
      }
    }
    return null
  }
  for (const c of root.children) {
    if (!('text' in c)) {
      const hit = walk(c)
      if (hit) return hit
    }
  }
  throw new Error('session id button not found')
}

async function flush(rounds = 6) {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

beforeEach(() => {
  vi.mocked(copyText).mockClear()
  vi.mocked(ElMessage.success).mockClear()
  vi.mocked(ElMessage.error).mockClear()
})

describe('SessionIdCaption', () => {
  it('居中小字显示「会话 #<id>」，点击复制并提示成功', async () => {
    const { root } = mountCaption('2357')
    const button = findButton(root)
    expect(subtreeText(button)).toBe('#2357')
    expect(button.props['aria-label']).toBe('复制会话 2357')
    expect(String(button.props.class)).toContain('session-id-caption')
    expect(button.props.title).toBe('复制会话 ID，反馈问题时提供给管理员')

    handlers.get(button)!.at(-1)!()
    await flush()
    expect(copyText).toHaveBeenCalledWith('2357')
    expect(ElMessage.success).toHaveBeenCalledWith('会话 ID 已复制')
  })

  it('复制失败：提示错误且不弹成功', async () => {
    vi.mocked(copyText).mockResolvedValueOnce(false)
    const { root } = mountCaption('11')
    handlers.get(findButton(root))!.at(-1)!()
    await flush()
    expect(ElMessage.error).toHaveBeenCalledWith('复制失败，请手动记录会话 ID')
    expect(ElMessage.success).not.toHaveBeenCalled()
  })
})
